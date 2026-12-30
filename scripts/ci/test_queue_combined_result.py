"""Authority and reuse boundaries of the actual merge-result gate."""

import copy
import base64
import json
import sys
from pathlib import Path
from unittest.mock import patch

import pytest

import queue_combined_result as queue

REAL_SOURCE_BRANCH = queue.source_branch
BASE, FIRST, SECOND, HEAD1, HEAD2 = (letter * 40 for letter in "abcde")


@pytest.fixture(autouse=True)
def ordinary_landing(monkeypatch):
    """Most cases here are ordinary, already routed PRs. The two rules have their own tests."""
    monkeypatch.setattr(queue, "source_branch", lambda *_: "fix/ordinary")
    monkeypatch.setattr(queue, "require_review_group", lambda _: None)


def test_queue_read_recovers_502_but_latest_failed_attempt_still_refuses():
    import subprocess

    state = {"repository": "hushh-labs/hushh-research", "members": [{"head": HEAD1, "number": 1}]}
    run = {"id": 7, "path": ".github/workflows/ci.yml", "name": "PR Validation",
           "event": "pull_request", "head_sha": HEAD1, "status": "completed",
           "conclusion": "failure", "run_attempt": 2, "run_started_at": "2026-11-12T12:00:00Z",
           "updated_at": "2026-11-12T12:01:00Z"}
    responses = [subprocess.CompletedProcess([], 1, "", "private body (HTTP 502)"),
                 subprocess.CompletedProcess([], 0, json.dumps({"total_count": 1, "workflow_runs": [run]}), ""),
                 subprocess.CompletedProcess([], 0, json.dumps({"total_count": 1, "jobs": [
                     {"name": "CI Status Gate", "conclusion": "failure"}]}), "")]
    owner = queue._module("verify-queue-entry-reuses-pr-validation.py", "retry_queue_attempt_owner")
    with patch.object(subprocess, "run", side_effect=responses) as read, patch("time.sleep") as sleep, \
         patch.object(queue, "_module", return_value=owner):
        with pytest.raises(owner.QueueEntryRejected, match="concluded failure"):
            queue.current_validations(state)
        assert read.call_count == 3
        sleep.assert_called_once_with(1)
        assert all(call.args[0][:2] == ["gh", "api"] for call in read.call_args_list)


def test_queue_api_preserves_existing_refusal_for_unavailable_readback():
    from github_team_authority import UnavailableRead

    with patch("github_team_authority.cli_read", side_effect=UnavailableRead(503)):
        with pytest.raises(queue.Refused, match="HTTP 503"):
            queue.api("repos/hushh-labs/hushh-research/pulls/1")


def entry(number, head, requester="kushaltrivedi5"):
    return {"id": f"entry-{number}", "position": number, "enqueuer": {"login": requester},
            "pullRequest": {"number": number, "headRefOid": head, "baseRefName": "main",
                            "state": "OPEN", "isDraft": False, "reviewDecision": "APPROVED",
                            "author": {"login": "kushaltrivedi5"}}}


def parents(*args):
    return {FIRST: f"{BASE} {HEAD1}", SECOND: f"{FIRST} {HEAD2}"}[args[-1]]


@pytest.mark.parametrize("branch", ["main", "dev", "uat", "integration/pr-train", "", "feature/other", "refs/tags/uat"])
def test_merge_group_context_accepts_only_protected_destination_refs(tmp_path, monkeypatch, branch):
    repository = "hushh-labs/hushh-research"
    event = tmp_path / "event.json"
    event.write_text(json.dumps({"action": "checks_requested", "repository": {"full_name": repository},
                                "merge_group": {"base_ref": f"refs/heads/{branch}",
                                                "base_sha": BASE, "head_sha": FIRST}}))
    for key, value in {"GITHUB_EVENT_PATH": str(event), "GITHUB_EVENT_NAME": "merge_group",
                       "GITHUB_REPOSITORY": repository, "GITHUB_SHA": FIRST}.items():
        monkeypatch.setenv(key, value)
    with patch.object(queue, "git", return_value=FIRST):
        if branch in queue.DESTINATIONS:
            assert queue.event_context()[:2] == (repository, branch)
        else:
            with pytest.raises(queue.Refused, match="Queue event"):
                queue.event_context()


def test_every_stacked_member_is_bound_to_current_head_and_requester():
    rows = [entry(1, HEAD1), entry(2, HEAD2, "ankitkumarsingh1702")]
    result = queue.members(BASE, SECOND, rows, "main", parents)
    assert [(row["number"], row["requester"]) for row in result] == [
        (1, "kushaltrivedi5"), (2, "ankitkumarsingh1702")]


@pytest.mark.parametrize("rows", [
    [entry(2, HEAD2)], [entry(1, HEAD1), entry(2, HEAD2), entry(3, HEAD1)],
    [entry(1, "f" * 40), entry(2, HEAD2)],
])
def test_missing_ambiguous_or_replaced_member_refuses(rows):
    with pytest.raises(queue.Refused):
        queue.members(BASE, SECOND, rows, "main", parents)


def test_outstanding_changes_refuse_even_with_same_source():
    row = entry(1, HEAD1)
    row["pullRequest"]["reviewDecision"] = "CHANGES_REQUESTED"
    with pytest.raises(queue.Refused):
        queue.members(BASE, FIRST, [row], "main", parents)


@pytest.mark.parametrize("change", [
    lambda pr: pr.pop("reviewDecision"),
    lambda pr: pr.update(reviewDecision="UNKNOWN"),
    lambda pr: pr.update(author={"login": ""}),
])
def test_absent_native_review_must_remain_explicit_and_owner_bound(change):
    row = entry(1, HEAD1)
    row["pullRequest"]["reviewDecision"] = None
    assert queue.members(BASE, FIRST, [row], "main", parents)[0]["review"] is None
    change(row["pullRequest"])
    with pytest.raises(queue.Refused):
        queue.members(BASE, FIRST, [row], "main", parents)


def null_review_policy():
    owners = ["kushaltrivedi5", "ankitkumarsingh1702"]
    return {"main": {"merge_users": owners + ["msainani"],
                     "protected_pipeline_edit_users": owners,
                     "protected_pipeline_paths": [".github/workflows/"],
                     "review_bypass_users": owners, "merge_queue_bypass_users": owners},
            "production": {"manual_dispatch_users": owners},
            "branch_flow": {"prepared_branches": {
                "dev": {"policy_key": "pr_train"}, "uat": {"policy_key": "uat_merge"}}},
            "pr_train": {"review_bypass_users": owners + ["parthmawai"],
                         "merge_queue_bypass_users": []},
            "uat_merge": {"review_bypass_users": owners + ["parthmawai"]}}


@pytest.mark.parametrize("native_review", [None, "APPROVED", "REVIEW_REQUIRED"])
@pytest.mark.parametrize("branch,author,requester,reviewer,state,commit,protected,allowed", [
    ("main", "kushaltrivedi5", "kushaltrivedi5", None, None, None, True, True),
    ("dev", "kushaltrivedi5", "kushaltrivedi5", None, None, None, True, True),
    ("uat", "ankitkumarsingh1702", "ankitkumarsingh1702", None, None, None, True, True),
    ("main", "msainani", "msainani", None, None, None, False, False),
    ("dev", "parthmawai", "parthmawai", None, None, None, False, True),
    ("uat", "parthmawai", "parthmawai", None, None, None, False, True),
    ("dev", "outside-user", "outside-user", None, None, None, False, False),
    ("uat", "outside-user", "outside-user", None, None, None, False, False),
    ("dev", "contributor", "parthmawai", None, None, None, False, False),
    ("main", "contributor", "msainani", "parthmawai", "APPROVED", HEAD1, False, True),
    ("main", "contributor", "outside-user", "parthmawai", "APPROVED", HEAD1, False, False),
    ("uat", "contributor", "contributor", "outside-user", "APPROVED", HEAD1, False, False),
    ("dev", "contributor", "parthmawai", "parthmawai", "APPROVED", HEAD2, False, False),
    ("uat", "contributor", "parthmawai", "contributor", "APPROVED", HEAD1, False, False),
    ("dev", "parthmawai", "parthmawai", None, None, None, True, False),
    ("uat", "parthmawai", "parthmawai", "ankitkumarsingh1702", "APPROVED", HEAD1, True, True),
    ("dev", "parthmawai", "parthmawai", "ankitkumarsingh1702", "APPROVED", HEAD2, True, False),
    ("main", "kushaltrivedi5", "kushaltrivedi5", "parthmawai", "CHANGES_REQUESTED", HEAD1, False, False),
    ("dev", "parthmawai", "parthmawai", "ankitkumarsingh1702", "DISMISSED", HEAD1, False, False),
])
def test_native_verdict_requires_current_review_or_exact_self_authority(
        native_review, branch, author, requester, reviewer, state, commit, protected, allowed):
    row = entry(1, HEAD1, requester)
    row["pullRequest"].update(author={"login": author}, reviewDecision=native_review, baseRefName=branch)
    included = queue.members(BASE, FIRST, [row], branch, parents)
    reviews = ([] if reviewer is None else [{"id": 1, "user": {"login": reviewer},
                                             "state": state, "commit_id": commit}])
    changed = ".github/workflows/ci.yml" if protected else "hushh-webapp/app/page.tsx"
    with patch.object(queue, "git", return_value=changed), patch.object(queue, "api", return_value=reviews):
        if allowed:
            result = queue.authorize("hushh-labs/hushh-research", branch, BASE, included,
                                     policy=null_review_policy())
            assert result[0]["review"] == native_review
            if author != requester:
                assert result[0]["approval_source"] == "current_head_review"
                assert result[0]["current_head_reviewers"] == [reviewer]
        else:
            with pytest.raises((queue.Refused, RuntimeError)):
                queue.authorize("hushh-labs/hushh-research", branch, BASE, included,
                                policy=null_review_policy())


def test_native_verdict_refuses_unbounded_review_inventory():
    row = entry(1, HEAD1)
    row["pullRequest"]["reviewDecision"] = None
    included = queue.members(BASE, FIRST, [row], "main", parents)
    reviews = [{"id": 1, "user": {"login": "parthmawai"},
                "state": "COMMENTED", "commit_id": HEAD1}] * 100
    with patch.object(queue, "git", return_value="hushh-webapp/app/page.tsx"), \
         patch.object(queue, "api", return_value=reviews), pytest.raises(RuntimeError, match="exceeded"):
        queue.authorize("hushh-labs/hushh-research", "main", BASE, included,
                        policy=null_review_policy())


def test_authorized_author_cannot_replace_actual_enqueuer():
    policy = {"main": {"merge_users": ["kushaltrivedi5"],
                       "protected_pipeline_edit_users": ["kushaltrivedi5", "ankitkumarsingh1702"]},
              "production": {"manual_dispatch_users": ["kushaltrivedi5"]}}
    included = queue.members(BASE, FIRST, [entry(1, HEAD1, "someone-else")], "main", parents)
    with patch.object(queue, "git", return_value=json.dumps(policy)), pytest.raises(queue.Refused, match="actual queue requester"):
        queue.authorize("hushh-labs/hushh-research", "main", BASE, included)


def test_protected_edit_requires_current_review_not_author_identity():
    policy = null_review_policy()
    policy["main"].update(review_bypass_users=[], merge_queue_bypass_users=[])
    included = queue.members(BASE, FIRST, [entry(1, HEAD1)], "main", parents)
    def source(*args):
        return json.dumps(policy) if args[0] == "show" else ".github/workflows/ci.yml"
    ordinary_review = [{"id": 1, "user": {"login": "parthmawai"},
                        "state": "APPROVED", "commit_id": HEAD1}]
    with patch.object(queue, "git", side_effect=source), patch.object(queue, "api", return_value=ordinary_review):
        with pytest.raises(queue.Refused, match="current-head approval"):
            queue.authorize("hushh-labs/hushh-research", "main", BASE, included)


@pytest.mark.parametrize("author,requester,review,allowed", [
    ("kushaltrivedi5", "kushaltrivedi5", "REVIEW_REQUIRED", True),
    ("kushaltrivedi5", "kushaltrivedi5", "APPROVED", True),
    ("ankitkumarsingh1702", "ankitkumarsingh1702", "REVIEW_REQUIRED", True),
    ("contributor", "kushaltrivedi5", "REVIEW_REQUIRED", False),
    ("kushaltrivedi5", "msainani", "REVIEW_REQUIRED", False),
    ("msainani", "msainani", "REVIEW_REQUIRED", False),
])
@pytest.mark.parametrize("branch", ["main", "dev", "uat", "integration/pr-train"])
def test_owner_self_approval_is_an_explicit_matching_queue_request(author, requester, review, allowed, branch):
    policy = null_review_policy()
    row = entry(1, HEAD1, requester)
    row["pullRequest"].update(author={"login": author}, reviewDecision=review, baseRefName=branch)
    included = queue.members(BASE, FIRST, [row], branch, parents)
    def source(*args):
        return json.dumps(policy) if args[0] == "show" else ".github/workflows/ci.yml"
    with patch.object(queue, "git", side_effect=source), patch.object(queue, "api", return_value=[]):
        if allowed:
            result = queue.authorize("hushh-labs/hushh-research", branch, BASE, included)
            assert result[0]["protected_approvals"] == [requester]
            assert result[0]["approval_source"] == "owner_queue_request"
        else:
            with pytest.raises(queue.Refused, match="current review"):
                queue.authorize("hushh-labs/hushh-research", branch, BASE, included)


@pytest.mark.parametrize("branch,lane", [("dev", "pr_train"), ("uat", "uat_merge")])
def test_maintainer_self_landing_keeps_protected_owner_approval_separate(branch, lane):
    policy = null_review_policy()
    policy[lane]["review_bypass_users"] = ["parthmawai"]
    row = entry(1, HEAD1, "parthmawai")
    row["pullRequest"].update(author={"login": "parthmawai"},
                              reviewDecision="REVIEW_REQUIRED", baseRefName=branch)
    def included():
        return queue.members(BASE, FIRST, [row], branch, parents)
    with patch.object(queue, "git", return_value="hushh-webapp/app/page.tsx"), \
         patch.object(queue, "api", return_value=[]):
        result = queue.authorize("hushh-labs/hushh-research", branch, BASE, included(), policy=policy)
        assert result[0]["approval_source"] == "maintainer_queue_request"
    with patch.object(queue, "git", return_value=".github/workflows/ci.yml"), \
         patch.object(queue, "api", return_value=[]):
        with pytest.raises(queue.Refused, match="current-head approval"):
            queue.authorize("hushh-labs/hushh-research", branch, BASE, included(), policy=policy)
    owner_review = [{"id": 1, "user": {"login": "ankitkumarsingh1702"},
                     "state": "APPROVED", "commit_id": HEAD1}]
    with patch.object(queue, "git", return_value=".github/workflows/ci.yml"), \
         patch.object(queue, "api", return_value=owner_review):
        result = queue.authorize("hushh-labs/hushh-research", branch, BASE, included(), policy=policy)
        assert result[0]["protected_approvals"] == ["ankitkumarsingh1702"]
    row["pullRequest"]["author"] = {"login": "another-user"}
    with patch.object(queue, "git", return_value="hushh-webapp/app/page.tsx"), \
         patch.object(queue, "api", return_value=[]):
        with pytest.raises(queue.Refused, match="current review"):
            queue.authorize("hushh-labs/hushh-research", branch, BASE, included(), policy=policy)


@pytest.mark.parametrize("branch,source,requester,allowed", [
    ("uat", "hotfix/uat-login", "parthmawai", False),
    ("uat", "uat-hotfix/login", "parthmawai", False),
    ("uat", "fix/uat-hotfix-login", "parthmawai", False),
    ("uat", "hotfix/uat-login", "ankitkumarsingh1702", True),
    ("uat", "train/26.12.9", "parthmawai", True),
    ("dev", "hotfix/uat-login", "parthmawai", True),
])
def test_only_pipeline_editors_land_an_urgent_uat_hotfix(monkeypatch, branch, source, requester, allowed):
    """Guards hotfix authority: an ordinary maintainer cannot land one, even with an owner's approval."""
    base_policy = queue._module("verify-pr-base-policy.py", "hotfix_prefix_owner")
    assert queue.URGENT_UAT_HOTFIX_PREFIXES == base_policy.URGENT_UAT_HOTFIX_PREFIXES
    monkeypatch.setattr(queue, "source_branch", REAL_SOURCE_BRANCH)
    policy = null_review_policy()
    policy["pr_train" if branch == "dev" else "uat_merge"]["review_bypass_users"] = ["parthmawai"]
    row = entry(1, HEAD1, requester)
    row["pullRequest"].update(author={"login": requester}, reviewDecision="APPROVED", baseRefName=branch)
    included = queue.members(BASE, FIRST, [row], branch, parents)
    review = [{"id": 1, "user": {"login": "kushaltrivedi5"}, "state": "APPROVED", "commit_id": HEAD1}]

    def read(path):
        return {"head": {"sha": HEAD1, "ref": source}} if path.endswith("/pulls/1") else review
    with patch.object(queue, "git", return_value="hushh-webapp/app/page.tsx"), patch.object(queue, "api", side_effect=read):
        def land():
            return queue.authorize("hushh-labs/hushh-research", branch, BASE, included, policy=policy)
        if allowed:
            assert "source_branch" not in land()[0]
        else:
            with pytest.raises(queue.Refused, match="Only pipeline editors"):
                land()


def test_unreadable_uat_source_branch_refuses():
    """Guards hotfix authority when GitHub returns another head or no branch name."""
    for head in ({"sha": HEAD2, "ref": "fix/x"}, {"sha": HEAD1, "ref": None}, None):
        with patch.object(queue, "api", return_value={"head": head}):
            with pytest.raises(queue.Refused, match="source branch"):
                REAL_SOURCE_BRANCH("hushh-labs/hushh-research", {"number": 1, "head": HEAD1})


def test_dev_authority_is_read_from_the_exact_current_main_revision():
    policy = {"main": {}, "pr_train": {"review_bypass_users": ["parthmawai"]}}
    encoded = base64.b64encode(json.dumps(policy).encode()).decode()
    def read(path):
        if path.endswith("/git/ref/heads/main"):
            return {"object": {"type": "commit", "sha": HEAD1}}
        assert path.endswith(f"config/ci-governance.json?ref={HEAD1}")
        return {"path": "config/ci-governance.json", "encoding": "base64", "content": encoded}
    with patch.object(queue, "api", side_effect=read):
        assert queue.authority_policy("hushh-labs/hushh-research", "dev", BASE) == (HEAD1, policy)
        assert queue.authority_policy(
            "hushh-labs/hushh-research", "uat-isolated", BASE, owner_admin=True
        ) == (HEAD1, policy)
    with patch.object(queue, "api") as api, patch.object(queue, "git", return_value=json.dumps(policy)):
        assert queue.authority_policy("hushh-labs/hushh-research", "uat-isolated", BASE) == (BASE, policy)
        api.assert_not_called()
    with patch.object(queue, "api", return_value={"object": {"sha": HEAD1}}):
        with pytest.raises(queue.Refused, match="authority"):
            queue.authority_policy("hushh-labs/hushh-research", "dev", BASE)
    def malformed(path):
        if path.endswith("/git/ref/heads/main"):
            return {"object": {"type": "commit", "sha": HEAD1}}
        return {"path": "config/ci-governance.json", "encoding": "base64", "content": "not-base64!"}
    with patch.object(queue, "api", side_effect=malformed):
        with pytest.raises(queue.Refused, match="malformed"):
            queue.authority_policy("hushh-labs/hushh-research", "uat", BASE)


@pytest.mark.parametrize("state,commit", [("APPROVED", HEAD2), ("DISMISSED", HEAD1),
                                          ("CHANGES_REQUESTED", HEAD1)])
def test_dev_maintainer_cannot_use_stale_or_withdrawn_owner_review(state, commit):
    owners = ["kushaltrivedi5", "ankitkumarsingh1702"]
    policy = {"main": {"merge_users": owners, "review_bypass_users": owners,
                       "protected_pipeline_edit_users": owners,
                       "protected_pipeline_paths": [".github/workflows/"]},
              "production": {"manual_dispatch_users": owners},
              "branch_flow": {"prepared_branches": {"dev": {"policy_key": "pr_train"}}},
              "pr_train": {"review_bypass_users": ["parthmawai"]}}
    row = entry(1, HEAD1, "parthmawai")
    row["pullRequest"].update(author={"login": "parthmawai"},
                              reviewDecision="REVIEW_REQUIRED", baseRefName="dev")
    included = queue.members(BASE, FIRST, [row], "dev", parents)
    reviews = [{"id": 1, "user": {"login": "kushaltrivedi5"}, "state": state, "commit_id": commit}]
    with patch.object(queue, "git", return_value=".github/workflows/ci.yml"), \
         patch.object(queue, "api", return_value=reviews):
        with pytest.raises((queue.Refused, RuntimeError)):
            queue.authorize("hushh-labs/hushh-research", "dev", BASE, included, policy=policy)


def test_queue_finish_refuses_when_main_authority_changes(tmp_path):
    receipt = tmp_path / "queue.json"
    original = {"base": BASE, "policy_revision": HEAD1}
    receipt.write_text(json.dumps({"state": original, "validations": [], "reuse": False}))
    changed = {**original, "policy_revision": HEAD2}
    with patch.object(sys, "argv", ["queue_combined_result.py", "finish", "--receipt", str(receipt)]), \
         patch.object(queue, "snapshot", return_value=changed), \
         patch.object(queue, "current_validations", return_value=[]):
        with pytest.raises(queue.Refused, match="changed"):
            queue.main()


@pytest.mark.parametrize("branch,change,allowed", [
    ("uat", "main_commit", True), ("dev", "main_commit", True),
    ("uat", "main_writer", True), ("dev", "main_writer", True),
    ("main", "main_writer", False),
    ("uat", "mergers", False), ("uat", "protected_owners", False),
    ("uat", "maintainers", False), ("uat", "unknown_policy", False),
    ("uat", "base", False), ("uat", "head", False), ("uat", "tree", False),
    ("uat", "members", False), ("uat", "attempt", False),
    ("uat", "missing_fingerprint", False), ("uat", "malformed_fingerprint", False),
])
def test_queue_finish_distinguishes_policy_inputs_from_main_provenance(tmp_path, monkeypatch, branch, change, allowed):
    policy = {"main": {"restrict_writes_to_merge_users": True,
                       "merge_users": ["merger"], "protected_pipeline_edit_users": ["owner"]},
              "uat_merge": {"review_bypass_users": ["maintainer"]}}
    original = {"branch": branch, "base": BASE, "head": HEAD1, "tree": FIRST,
                "members": [{"requester": "maintainer", "protected_approvals": ["owner"]}],
                "policy_revision": HEAD1, "policy_fingerprint": queue.policy_fingerprint(policy, branch)}
    updated = copy.deepcopy(policy)
    current = copy.deepcopy(original)
    current["policy_revision"] = HEAD2
    validations = [{"run": 1, "attempt": 1}]
    if change == "main_writer":
        updated["main"]["restrict_writes_to_merge_users"] = False
    if change == "mergers":
        updated["main"]["merge_users"] = ["replacement"]
    if change == "protected_owners":
        updated["main"]["protected_pipeline_edit_users"] = ["replacement"]
    if change == "maintainers":
        updated["uat_merge"]["review_bypass_users"] = []
    if change == "unknown_policy":
        updated["new_authority"] = True
    current["policy_fingerprint"] = queue.policy_fingerprint(updated, branch)
    if change in ("base", "head", "tree"):
        current[change] = SECOND
    if change == "members":
        current["members"][0]["protected_approvals"] = []
    if change == "attempt":
        validations[0]["attempt"] = 2
    if change == "missing_fingerprint":
        original.pop("policy_fingerprint")
    if change == "malformed_fingerprint":
        original["policy_fingerprint"] = "invalid"
    receipt = tmp_path / "queue.json"
    receipt.write_text(json.dumps({"state": original, "validations": [{"run": 1, "attempt": 1}], "reuse": False}))
    monkeypatch.setenv("COMBINED_RESULT", "success")
    with patch.object(sys, "argv", ["queue_combined_result.py", "finish", "--receipt", str(receipt)]), \
         patch.object(queue, "snapshot", return_value=current) as snapshot, \
         patch.object(queue, "current_validations", return_value=validations):
        if allowed:
            queue.main()
        else:
            with pytest.raises(queue.Refused, match="changed"):
                queue.main()
        snapshot.assert_called_once()
    assert policy["main"]["restrict_writes_to_merge_users"] is True


@pytest.mark.parametrize("author", ["parthmawai", "contributor"])
@pytest.mark.parametrize("resolution", ["missing", "self-withdrawn", "independent-owner", "other-head"])
def test_authority_rechecks_dismissal_after_enqueue_on_both_review_routes(author, resolution):
    policy = null_review_policy()
    editor, other = policy["main"]["protected_pipeline_edit_users"]
    member = {"author": author, "requester": author, "number": 42, "review": "APPROVED",
              "head": HEAD1, "combined": FIRST}
    reviews = [{"id": 1, "user": {"login": editor}, "state": "DISMISSED",
                "submitted_at": "2026-12-25T11:25:40Z", "commit_id": HEAD2},
               {"id": 2, "user": {"login": "parthmawai"}, "state": "APPROVED",
                "submitted_at": "2026-12-25T14:41:08Z", "commit_id": HEAD1}]
    if resolution in ("independent-owner", "other-head"):
        reviews.append({"id": 3, "user": {"login": other}, "state": "APPROVED",
                        "submitted_at": "2026-12-25T14:42:00Z",
                        "commit_id": HEAD2 if resolution == "other-head" else HEAD1})
    event = {"event": "review_dismissed", "created_at": "2026-12-25T14:41:07Z",
             "actor": {"login": editor if resolution == "self-withdrawn" else author},
             "dismissed_review": {"review_id": 1, "state": "changes_requested"}}

    def read(path):
        if "/pulls/42/reviews?" in path:
            return reviews
        assert "/issues/42/events?" in path
        return [{"event": "labeled"}] * 100 if path.endswith("page=1") else [event]

    with patch.object(queue, "git", return_value="README.md"), patch.object(queue, "api", side_effect=read):
        if resolution in ("missing", "other-head"):
            with pytest.raises(RuntimeError, match="#11902"):
                queue.authorize("hushh-labs/hushh-research", "dev", BASE, [member], policy=policy)
        else:
            queue.authorize("hushh-labs/hushh-research", "dev", BASE, [member], policy=policy)
            assert editor not in member["current_head_reviewers"]


def test_self_withdrawal_does_not_restore_an_older_protected_approval():
    guard = queue._module("verify-protected-pipeline-edits.py", "withdrawn_history")
    reviews = [{"id": i, "user": {"login": "editor"}, "state": state,
                "submitted_at": f"2026-12-25T11:25:0{i}Z", "commit_id": HEAD1}
               for i, state in [(1, "APPROVED"), (2, "DISMISSED")]]
    event = {"event": "review_dismissed", "created_at": "2026-12-25T14:41:07Z",
             "actor": {"login": "editor"}, "dismissed_review": {"review_id": 2, "state": "changes_requested"}}
    latest = guard.uncontested_reviews("owner/repo", 1, HEAD1, author="author", owners=["editor"],
                                       read=lambda path: reviews if "/reviews?" in path else [event])
    assert not guard.approved_owners(latest, HEAD1, ["editor"])
    with pytest.raises(guard.GuardResolutionError, match="#11902"):
        guard.uncontested_reviews("owner/repo", 1, HEAD1, author="author", owners=["editor"],
                                  read=lambda path: reviews if "/reviews?" in path else {"message": "denied"})


@pytest.mark.parametrize("state", ["CHANGES_REQUESTED", "DISMISSED", "unknown"])
def test_owner_queue_request_cannot_silently_override_review_history(state):
    guard = queue._module("verify-protected-pipeline-edits.py", "owner_review_history")
    rows = [{"id": 1, "user": {"login": "reviewer"}, "state": state, "commit_id": HEAD1}]
    with pytest.raises((guard.PolicyError, guard.GuardResolutionError)):
        guard.uncontested_reviews("hushh-labs/hushh-research", 1, HEAD1, author="author", owners=["reviewer"], read=lambda _: rows)
    if state == "CHANGES_REQUESTED":
        rows.append({"id": 2, "user": {"login": "reviewer"}, "state": "APPROVED", "commit_id": HEAD1})
        guard.uncontested_reviews("hushh-labs/hushh-research", 1, HEAD1, author="author", owners=["reviewer"], read=lambda _: rows)


@pytest.mark.parametrize("commit", [None, "", "invalid"])
def test_owner_queue_request_refuses_unbound_decisive_review(commit):
    guard = queue._module("verify-protected-pipeline-edits.py", "owner_review_commit")
    rows = [{"id": 1, "user": {"login": "reviewer"}, "state": "DISMISSED", "commit_id": commit}]
    with pytest.raises(guard.GuardResolutionError, match="verified commit"):
        guard.uncontested_reviews("hushh-labs/hushh-research", 1, HEAD1, author="author", owners=["reviewer"], read=lambda _: rows)


def test_owner_queue_request_refuses_incomplete_review_inventory():
    guard = queue._module("verify-protected-pipeline-edits.py", "owner_review_inventory")
    rows = [{"id": 1, "user": {"login": "reviewer"}, "state": "COMMENTED", "commit_id": HEAD1}] * 100
    with pytest.raises(guard.GuardResolutionError, match="exceeded"):
        guard.uncontested_reviews("hushh-labs/hushh-research", 1, HEAD1, author="author", owners=["reviewer"], read=lambda _: rows)


def receipt_fixture():
    state = {"repository": "hushh-labs/hushh-research", "base": BASE, "tree": FIRST}
    validation = {"run": 5, "attempt": 2, "number": 1, "head": HEAD1}
    receipt = {"version": 2, "repository": state["repository"], "event": "pull_request",
               "run": 5, "attempt": 2, "pr": 1, "head": HEAD1, "base": BASE,
               "tree": FIRST, "selection_exact": True, "level": "focused", "result": "success"}
    return state, validation, receipt


@pytest.mark.parametrize("field,value", [
    ("tree", SECOND), ("base", SECOND), ("attempt", 1), ("selection_exact", False),
    ("head", HEAD2), ("result", "cancelled"), ("level", "diagnostic"), ("version", 1),
])
def test_only_identical_tested_inputs_can_be_reused(field, value):
    state, validation, receipt = receipt_fixture()
    assert queue.receipt_matches(receipt, state, validation)
    changed = copy.deepcopy(receipt)
    changed[field] = value
    assert not queue.receipt_matches(changed, state, validation)


def test_two_individually_green_prs_require_combined_execution():
    state, validation, _ = receipt_fixture()
    assert not queue.reusable(state, [validation, {**validation, "number": 2}],
                              read=lambda _: pytest.fail("Must not use a single-PR artifact"))


def test_missing_legacy_receipt_requests_checks_instead_of_branch_sync():
    state, validation, _ = receipt_fixture()
    reasons = []
    assert not queue.reusable(state, [validation], read=lambda _: {"total_count": 0, "artifacts": []}, reasons=reasons)
    assert reasons == ["combined_input_receipt_missing_or_expired"]


@pytest.mark.parametrize("later_state", ["failure", "in_progress"])
def test_new_attempt_during_inspection_invalidates_old_green(later_state):
    state = {"repository": "hushh-labs/hushh-research", "members": [{"number": 1, "head": HEAD1}]}
    run = {"id": 5, "path": ".github/workflows/ci.yml", "name": "PR Validation",
           "event": "pull_request", "head_sha": HEAD1, "status": "completed",
           "conclusion": "success", "created_at": "2026-11-03T01:00:00Z",
           "run_started_at": "2026-11-03T01:00:00Z", "updated_at": "2026-11-03T01:01:00Z",
           "run_attempt": 1, "pull_requests": [{"number": 1, "head": {"sha": HEAD1}}]}
    later = {**run, "id": 6, "run_started_at": "2026-11-03T02:00:00Z",
             "updated_at": "2026-11-03T02:01:00Z", "status": "completed" if later_state == "failure" else later_state,
             "conclusion": "failure" if later_state == "failure" else None}
    reads = 0
    def read(path):
        nonlocal reads
        if "/runs?" in path:
            reads += 1
            return {"total_count": reads, "workflow_runs": [run] if reads == 1 else [run, later]}
        if "/jobs?" in path:
            return {"total_count": 1, "jobs": [{"name": "CI Status Gate", "conclusion": "success"}]}
        return run
    owner = queue._module("verify-queue-entry-reuses-pr-validation.py", "queue_attempt_test_owner")
    with pytest.raises(owner.QueueEntryRejected, match="Competing validation"):
        with patch.object(queue, "_module", return_value=owner):
            queue.current_validations(state, read=read)


def test_owner_admin_rechecks_inputs_before_mutation(tmp_path):
    proof = {"state": {"repository": "hushh-labs/hushh-research", "branch": "main", "base": BASE, "tree": FIRST}}
    changed = copy.deepcopy(proof)
    changed["state"]["base"] = SECOND
    with patch.object(queue, "owner_admin_snapshot", side_effect=[proof, changed]), \
         patch.object(queue.subprocess, "run") as write:
        with pytest.raises(queue.Refused, match="changed before merge"):
            queue.owner_admin_merge(8825, HEAD1, tmp_path / "receipt.json", apply=True)
        write.assert_not_called()


@pytest.mark.parametrize("request_exit", [0, 1, "timeout"])
def test_owner_admin_reconciles_response_without_second_merge(tmp_path, request_exit):
    from types import SimpleNamespace
    proof = {"state": {"repository": "hushh-labs/hushh-research", "branch": "main", "base": BASE, "tree": FIRST}}
    commit = {"tree": {"sha": FIRST}, "parents": [{"sha": BASE}, {"sha": HEAD1}]}
    with patch.object(queue, "owner_admin_snapshot", return_value=proof), \
         patch.object(queue.subprocess, "run", return_value=SimpleNamespace(returncode=request_exit),
                      side_effect=queue.subprocess.TimeoutExpired("gh", 60) if request_exit == "timeout" else None) as write, \
         patch.object(queue, "api", side_effect=[{"merged": True, "merge_commit_sha": SECOND}, commit]):
        receipt = tmp_path / "receipt.json"
        queue.owner_admin_merge(8825, HEAD1, receipt, apply=True)
        write.assert_called_once()
        assert json.loads(receipt.read_text())["landed"] == SECOND


@pytest.mark.parametrize("changed", ["base", "tree", "unreadable"])
def test_owner_admin_records_confirmed_unqualified_landing_before_refusal(tmp_path, changed):
    from types import SimpleNamespace
    proof = {"state": {"repository": "hushh-labs/hushh-research", "branch": "uat", "base": BASE, "tree": FIRST}}
    commit = {"tree": {"sha": SECOND if changed == "tree" else FIRST},
              "parents": [{"sha": SECOND if changed == "base" else BASE}, {"sha": HEAD1}]}
    readback = queue.subprocess.CalledProcessError(1, "gh") if changed == "unreadable" else commit
    with patch.object(queue, "owner_admin_snapshot", return_value=proof), \
         patch.object(queue.subprocess, "run", return_value=SimpleNamespace(returncode=0)) as write, \
         patch.object(queue, "api", side_effect=[{"merged": True, "merge_commit_sha": SECOND}, readback]):
        receipt = tmp_path / "receipt.json"
        with pytest.raises((queue.Refused, queue.subprocess.CalledProcessError)):
            queue.owner_admin_merge(9052, HEAD1, receipt, apply=True)
        write.assert_called_once()
        result = json.loads(receipt.read_text())
        assert result["outcome"] == "merged_unqualified"
        assert result["landed"] == SECOND
        assert result["state"] == proof["state"]
        if changed != "unreadable":
            assert result["observed_commit"] == {
                "tree": commit["tree"]["sha"], "parents": [p["sha"] for p in commit["parents"]]}


@pytest.mark.parametrize("readback", [{"merged": False}, queue.Refused("GitHub authority read unavailable (HTTP 503)")])
def test_owner_admin_never_replays_unconfirmed_merge(tmp_path, readback):
    from types import SimpleNamespace
    proof = {"state": {"repository": "hushh-labs/hushh-research", "branch": "main", "base": BASE, "tree": FIRST}}
    with patch.object(queue, "owner_admin_snapshot", return_value=proof), \
         patch.object(queue.subprocess, "run", return_value=SimpleNamespace(returncode=1)) as write, \
         patch.object(queue, "api", side_effect=[readback]):
        receipt = tmp_path / "receipt.json"
        reason = "not confirmed" if isinstance(readback, dict) else "outcome uncertain"
        with pytest.raises(queue.Refused, match=reason):
            queue.owner_admin_merge(8825, HEAD1, receipt, apply=True)
        write.assert_called_once()
        assert json.loads(receipt.read_text())["outcome"] == "not_confirmed"


@pytest.mark.parametrize("actor,author", [("outsider", "outsider"), ("kushaltrivedi5", "someone-else")])
def test_owner_admin_requires_same_named_owner_not_org_admin_status(actor, author):
    repo = "hushh-labs/hushh-research"
    policy = {"main": {"merge_users": ["kushaltrivedi5"],
                       "merge_queue_bypass_users": ["kushaltrivedi5"],
                       "review_bypass_users": ["kushaltrivedi5"],
                       "protected_pipeline_edit_users": ["kushaltrivedi5"]}}
    pr = {"state": "open", "draft": False, "head": {"sha": HEAD1, "repo": {"full_name": repo}},
          "base": {"ref": "main", "sha": BASE}, "user": {"login": author}}
    with patch.object(queue, "api", side_effect=[{"login": actor}, pr, {"object": {"sha": BASE}}]), \
         patch.object(queue, "git", return_value=json.dumps(policy)), \
         patch.object(queue.subprocess, "run") as run:
        with pytest.raises(queue.Refused, match="Only the named owner"):
            queue.owner_admin_snapshot(8825, HEAD1)
        assert run.call_count == 1 and run.call_args.args[0][:2] == ["git", "fetch"]


@pytest.mark.parametrize("branch", ["main", "dev", "uat", "uat-isolated"])
def test_owner_admin_binds_destination_policy_guard_and_exact_tree(branch):
    from types import SimpleNamespace
    from pathlib import Path
    import prepared_branch_governance as prepared
    import github_team_authority as team

    repository = "hushh-labs/hushh-research"
    policy = json.loads((Path(__file__).resolve().parents[2] / "config/ci-governance.json").read_text())
    policy["authorization"] = {
        "native_teams": True,
        "owner_ring_ceiling_users": ["synthetic-owner"],
        "owner_ring_teams": ["pipeline-editors", "deploy-production"],
    }
    policy = team.project_policy(policy, {slug: ["synthetic-owner"] for slug in team.TEAM_IDS})
    actor = "synthetic-owner"
    pr = {"state": "open", "draft": False,
          "head": {"sha": HEAD1, "repo": {"full_name": repository}},
          "base": {"ref": branch, "sha": BASE}, "user": {"login": actor}}
    seen = []
    governance = SimpleNamespace(reconcile_owner_admin_ruleset=lambda p, **kw: seen.append(kw))
    guard = SimpleNamespace(resolve_allowed_users=lambda p: p["protected_pipeline_edit_users"],
                            uncontested_reviews=lambda *a, **kw: None)
    modules = {"apply-governance.py": governance, "verify-protected-pipeline-edits.py": guard,
               "prepared_branch_governance.py": prepared}
    def git(*args):
        return json.dumps(policy) if args[0] == "show" else FIRST
    threads = {"data": {"repository": {"pullRequest": {"reviewThreads": {
        "totalCount": 0, "pageInfo": {"hasNextPage": False}, "nodes": []}}}}}
    with patch.object(queue, "api", side_effect=[{"login": actor}, pr, {"object": {"sha": BASE}}]) as api, \
         patch.object(team, "local_policy", return_value=policy) as team_policy, \
         patch.object(queue, "git", side_effect=git), \
         patch.object(queue, "authority_policy", return_value=(BASE, policy)) as authority, \
         patch.object(queue, "_module", side_effect=lambda name, *_: modules[name]), \
         patch.object(queue, "current_validations", return_value=[{"exact": True}]), \
         patch.object(queue, "reusable", return_value=True), \
         patch.object(queue.subprocess, "run", return_value=SimpleNamespace(returncode=0)) as run, \
         patch.object(queue.subprocess, "check_output", return_value=json.dumps(threads)):
        proof = queue.owner_admin_snapshot(8891, HEAD1)
    assert proof["state"]["branch"] == branch and proof["state"]["tree"] == FIRST
    authority.assert_called_once_with(repository, branch, BASE, owner_admin=True)
    team_policy.assert_called_once_with(policy, actor=actor, read=api)
    assert api.call_args_list[-1].args == (f"repos/{repository}/git/ref/heads/{branch}",)
    assert seen == [{"branch": branch, "verify_only": True}]
    assert run.call_args_list[0].args[0][3] == branch
    assert run.call_args_list[1].kwargs["env"]["GITHUB_BRANCH"] == branch


def test_semantic_pipeline_guard_uses_actual_main_callers_without_gating_local_scripts():
    import subprocess
    guard = queue._module("verify-protected-pipeline-edits.py", "semantic_actual_main")
    revision = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
    manifest = "hushh-webapp/package.json"
    baseline = json.loads(subprocess.check_output(["git", "show", f"{revision}:{manifest}"], text=True))
    roots = guard._ci_npm_roots(revision)
    reachable = guard._reachable_npm_scripts(baseline["scripts"], roots)
    assert {"lint", "typecheck", "verify:account-session"} <= reachable
    assert not {"dev", "format"} & reachable
    assert guard.semantic_pipeline_changes(list(guard.SEMANTIC_PIPELINE_PATHS), base=revision, head=revision) == []
    for kind in ("dependency", "dev", "format", "lint", "prelint", "transitive"):
        before, after = copy.deepcopy(baseline), copy.deepcopy(baseline)
        if kind == "dependency":
            after.setdefault("devDependencies", {})["some-package"] = "1.2.3"
        elif kind == "transitive":
            before["scripts"]["lint"] = after["scripts"]["lint"] = "npm run internal:ci"
            before["scripts"]["internal:ci"] = "eslint ."
            after["scripts"]["internal:ci"] = "echo bypass"
        else:
            after["scripts"][kind] = "echo changed"
        def read(rev, path):
            assert path == manifest and rev in {BASE, HEAD1}
            return json.dumps(before if rev == BASE else after)
        result = guard.semantic_pipeline_changes([manifest], base=BASE, head=HEAD1, authority=revision,
                                                 read_blob=read, script_roots=roots)
        assert result == ([manifest] if kind in {"lint", "prelint", "transitive"} else [])
    assert guard.semantic_pipeline_changes(["hushh-webapp/app/page.tsx"], base=None, head=None,
                                           read_blob=lambda *_: pytest.fail("Unrelated product read manifests")) == []


@pytest.mark.parametrize("malformed", ["{", "[]", '{"scripts":null}', '{"scripts":{"lint":false}}'])
def test_semantic_pipeline_guard_refuses_malformed_or_deleted_manifest(malformed):
    import subprocess
    guard = queue._module("verify-protected-pipeline-edits.py", "semantic_bad_manifest")
    with pytest.raises(guard.GuardResolutionError):
        guard.semantic_pipeline_changes(["hushh-webapp/package.json"], base=BASE, head=HEAD1,
            read_blob=lambda *_: malformed, script_roots={"lint"})
    with pytest.raises(guard.GuardResolutionError):
        guard.semantic_pipeline_changes(["hushh-webapp/package.json"], base=BASE, head=HEAD1,
            read_blob=lambda *_: (_ for _ in ()).throw(subprocess.CalledProcessError(128, "git show")), script_roots={"lint"})


def test_semantic_backend_manifest_allows_additions_but_protects_removal_and_refuses_options():
    guard = queue._module("verify-protected-pipeline-edits.py", "semantic_backend_manifest")
    path = "consent-protocol/scripts/test-ci.manifest.txt"
    before = "# lifecycle\ntests/test_lifecycle.py\ntests/test_owner.py\n"
    for after, expected in ((before + "tests/test_new.py\n", []),
                            (before + "# another comment\n", []),
                            ("tests/test_lifecycle.py\n", [path])):
        assert guard.semantic_pipeline_changes([path], base=BASE, head=HEAD1,
            read_blob=lambda revision, _: before if revision == BASE else after) == expected
    for addition in ("--ignore=tests", "tests/../elsewhere.py", "tests/test_x.py -k harmless", "tests/test_x.py;echo", "tests/test_owner.py"):
        with pytest.raises(guard.GuardResolutionError):
            guard.semantic_pipeline_changes([path], base=BASE, head=HEAD1,
                read_blob=lambda revision, _: before if revision == BASE else before + addition + "\n")


@pytest.mark.parametrize("script_changed,owner_review,allowed", [(False, False, True), (True, False, False), (True, True, True)])
def test_trusted_queue_requires_owner_only_for_ci_manifest_script_changes(script_changed, owner_review, allowed):
    guard = queue._module("verify-protected-pipeline-edits.py", "semantic_queue_guard")
    semantic = guard.semantic_pipeline_changes
    before = {"scripts": {"lint": "eslint .", "dev": "next dev"}}
    after = copy.deepcopy(before)
    after["scripts"]["lint" if script_changed else "dev"] = "echo changed"
    def check(paths, **kwargs):
        return semantic(paths, **kwargs, script_roots={"lint"},
            read_blob=lambda revision, _: json.dumps(before if revision == BASE else after))
    guard.semantic_pipeline_changes = check
    original_module = queue._module
    def module(name, label):
        return guard if name == "verify-protected-pipeline-edits.py" else original_module(name, label)
    row = entry(1, HEAD1, "parthmawai")
    row["pullRequest"].update(author={"login": "parthmawai"}, reviewDecision=None, baseRefName="dev")
    included = queue.members(BASE, FIRST, [row], "dev", parents)
    reviews = ([{"id": 1, "user": {"login": "ankitkumarsingh1702"}, "state": "APPROVED", "commit_id": HEAD1}]
               if owner_review else [])
    with patch.object(queue, "_module", side_effect=module), \
         patch.object(queue, "git", side_effect=lambda *args: BASE if args[0] == "rev-parse" else "hushh-webapp/package.json"), \
         patch.object(queue, "api", return_value=reviews):
        if allowed:
            queue.authorize("hushh-labs/hushh-research", "dev", BASE, included, policy=null_review_policy())
        else:
            with pytest.raises(queue.Refused, match="current-head approval"):
                queue.authorize("hushh-labs/hushh-research", "dev", BASE, included, policy=null_review_policy())


def test_pr_semantic_guard_attributes_authored_manifest_changes_not_destination_additions(tmp_path, monkeypatch):
    import subprocess

    guard = queue._module("verify-protected-pipeline-edits.py", "authored_semantic_guard")
    repository = tmp_path / "repository"
    repository.mkdir()

    def git(*args):
        return subprocess.check_output(["git", *args], cwd=repository, text=True).strip()

    git("init", "-q")
    git("config", "user.name", "Synthetic reviewer")
    git("config", "user.email", "synthetic@example.invalid")
    manifest = "consent-protocol/scripts/test-ci.manifest.txt"
    (repository / "consent-protocol/scripts").mkdir(parents=True)
    (repository / "config").mkdir()
    (repository / "config/ci-governance.json").write_text(json.dumps({"main": {
        "protected_pipeline_edit_users": ["kushaltrivedi5"], "protected_pipeline_paths": ["scripts/ci/"]}}))

    def commit(tests):
        (repository / manifest).write_text(tests)
        git("add", ".")
        git("-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "-qm", "fixture")
        return git("rev-parse", "HEAD")

    seed = commit("tests/a.py\n")
    target = commit("tests/a.py\ntests/b.py\n")
    git("checkout", "-qb", "feature", seed)
    head = commit("tests/a.py\ntests/c.py\n")
    monkeypatch.chdir(repository)
    monkeypatch.setattr(guard, "REPO_ROOT", repository)
    monkeypatch.setattr(guard, "_files_from_event", lambda _args: [manifest])
    with patch.object(guard, "_owner_approvals", return_value=[]) as approvals:
        event = tmp_path / "event.json"
        monkeypatch.setenv("GITHUB_EVENT_NAME", "pull_request")
        monkeypatch.setenv("GITHUB_EVENT_PATH", str(event))
        monkeypatch.setenv("GITHUB_REPOSITORY", "hushh-labs/hushh-research")
        monkeypatch.setattr(sys, "argv", ["verify-protected-pipeline-edits.py"])

        def request(candidate):
            event.write_text(json.dumps({"pull_request": {
                "number": 1, "user": {"login": "imsharukhan"},
                "base": {"sha": target}, "head": {"sha": candidate}}}))
            return guard.main()

        # The prior direct-tip comparison mistakes B's absence for a deletion.
        assert guard.semantic_pipeline_changes([manifest], base=target, head=head) == [manifest]
        semantic = guard.semantic_pipeline_changes
        with patch.object(guard, "semantic_pipeline_changes", wraps=semantic) as classification:
            assert request(head) == 0
        assert classification.call_args.kwargs["base"] == seed
        assert classification.call_args.kwargs["authority"] == target
        approvals.assert_not_called()
        removed = commit("tests/c.py\n")
        assert request(removed) == 1
        assert approvals.call_count == 1
        with pytest.raises(guard.GuardResolutionError, match="unavailable"):
            request("f" * 40)


def test_authored_manifest_comparison_refuses_ambiguous_history(tmp_path):
    guard = queue._module("verify-protected-pipeline-edits.py", "ambiguous_semantic_guard")
    with patch("process_group.bounded_stdout", return_value=f"{BASE}\n{HEAD1}\n".encode()):
        with pytest.raises(guard.GuardResolutionError, match="ambiguous"):
            guard.authored_change_base(BASE, HEAD1, repository_root=tmp_path)


def test_semantic_guard_reads_candidate_objects_from_separate_shallow_authority(tmp_path):
    import importlib.util
    import os
    import shutil
    import subprocess
    from pathlib import Path

    source, authority, candidate = (tmp_path / name for name in ("source", "authority", "candidate"))
    source.mkdir()
    def git(*args, cwd=source):
        return subprocess.check_output(["git", *args], cwd=cwd, text=True).strip()
    git("init", "-q")
    git("config", "user.name", "Synthetic reviewer")
    git("config", "user.email", "synthetic@example.invalid")
    def commit():
        git("add", ".")
        git("-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "-qm", "fixture")
        return git("rev-parse", "HEAD")
    manifest = "hushh-webapp/package.json"
    for directory in ("scripts/ci", ".github/workflows", "hushh-webapp", "config"):
        (source / directory).mkdir(parents=True, exist_ok=True)
    guard_path = Path(__file__).with_name("verify-protected-pipeline-edits.py")
    shutil.copyfile(guard_path, source / "scripts/ci/verify-protected-pipeline-edits.py")
    (source / ".github/workflows/ci.yml").write_text("run: npm run lint\n")
    (source / "config/ci-governance.json").write_text(json.dumps({"main": {
        "protected_pipeline_edit_users": ["kushaltrivedi5"], "protected_pipeline_paths": ["scripts/ci/"]}}))
    before = {"scripts": {"lint": "eslint .", "dev": "next dev"}}
    (source / manifest).write_text(json.dumps(before))
    base = commit()
    git("clone", "--depth", "1", source.as_uri(), str(authority), cwd=tmp_path)
    (source / manifest).write_text(json.dumps({"scripts": {"lint": "echo bypass", "dev": "next dev"}}))
    head = commit()
    git("clone", "--no-local", str(source), str(candidate), cwd=tmp_path)
    assert subprocess.run(["git", "cat-file", "-e", head], cwd=authority, capture_output=True).returncode != 0
    spec = importlib.util.spec_from_file_location("separate_shallow_guard", authority / "scripts/ci/verify-protected-pipeline-edits.py")
    guard = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(guard)
    assert guard.semantic_pipeline_changes([manifest], base=base, head=head, authority=base,
                                           repository_root=candidate) == [manifest]
    # New Main caller objects need not be in the earlier candidate checkout.
    (source / ".github/workflows/ci.yml").write_text("run: npm run lint\nrun: npm run extra:ci\n")
    latest = commit()
    assert subprocess.run(["git", "cat-file", "-e", latest], cwd=candidate, capture_output=True).returncode != 0
    assert "extra:ci" in guard._ci_npm_roots(latest, repository_root=candidate)
    command = [sys.executable, str(authority / "scripts/ci/verify-protected-pipeline-edits.py"),
               "--files", manifest, "--base-sha", base, "--head-sha", head, "--actor", "ordinary-contributor"]
    event = tmp_path / "pull-request-event.json"
    event.write_text(json.dumps({"pull_request": {"base": {"sha": base}}}))
    env = {**os.environ, "GITHUB_EVENT_NAME": "pull_request", "GITHUB_EVENT_PATH": str(event)}
    result = subprocess.run(command, cwd=candidate, text=True, capture_output=True, env=env)
    assert result.returncode == 1 and "non-sanctioned actor" in result.stdout, result.stdout + result.stderr
    dependency_only = copy.deepcopy(before)
    dependency_only["dependencies"] = {"example": "1.0.0"}
    (source / manifest).write_text(json.dumps(dependency_only))
    clean_head = commit()
    git("fetch", "origin", clean_head, cwd=candidate)
    command[command.index("--head-sha") + 1] = clean_head
    result = subprocess.run(command, cwd=candidate, text=True, capture_output=True, env=env)
    assert result.returncode == 0, result.stdout + result.stderr


@pytest.fixture
def tested_pr_merge(tmp_path, monkeypatch):
    """Real merge of a behind feature, with edits on independent lines."""
    import subprocess

    monkeypatch.chdir(tmp_path)
    def git(*args):
        return subprocess.check_output(["git", "-c", "core.hooksPath=/dev/null",
                                       "-c", "commit.gpgsign=false", *args], text=True).strip()
    git("init", "-q")
    git("config", "user.name", "Synthetic reviewer")
    git("config", "user.email", "synthetic@example.invalid")
    content = [f"line {number}\n" for number in range(30)]
    (tmp_path / "shared.txt").write_text("".join(content))
    git("add", ".")
    git("commit", "-qm", "seed")
    seed = git("rev-parse", "HEAD")

    def merge(destination_file="shared.txt", *, rename=False):
        git("checkout", "-q", "--detach", seed)
        if destination_file == "shared.txt":
            changed = content.copy()
            changed[2] = "destination edit\n"
            (tmp_path / destination_file).write_text("".join(changed))
        else:
            (tmp_path / destination_file).write_text("destination only\n")
        git("add", ".")
        git("commit", "-qm", "destination")
        base = git("rev-parse", "HEAD")
        git("checkout", "-q", "--detach", seed)
        changed = content.copy()
        changed[28] = "feature edit\n"
        (tmp_path / "shared.txt").write_text("".join(changed))
        if rename:
            git("mv", "shared.txt", "renamed.txt")
        git("add", ".")
        git("commit", "-qm", "feature")
        head = git("rev-parse", "HEAD")
        git("checkout", "-q", "--detach", base)
        git("merge", "--no-ff", "--no-edit", head)
        event = tmp_path / "event.json"
        event.write_text(json.dumps({"pull_request": {"number": 1,
                         "base": {"sha": base}, "head": {"sha": head}}}))
        for key, value in {"GITHUB_EVENT_PATH": str(event), "GITHUB_EVENT_NAME": "pull_request",
                           "GITHUB_REPOSITORY": "hushh-labs/hushh-research",
                           "GITHUB_SHA": git("rev-parse", "HEAD"), "GITHUB_RUN_ID": "5",
                           "GITHUB_RUN_ATTEMPT": "2", "CI_VALIDATION_LEVEL": "focused",
                           "QUEUE_AUTH_HEALTH_ONLY": "false", "QUEUE_LANES_DEFERRED": "false",
                           "QUEUE_SELECTION_FILE": str(tmp_path / "selection.json")}.items():
            monkeypatch.setenv(key, value)
        paths = ["shared.txt", "renamed.txt"] if rename else ["shared.txt"]
        (tmp_path / "selection.json").write_text(json.dumps(json.dumps(paths)))
        return base, head
    return merge


def test_behind_pr_reuses_only_identical_actual_selection(tested_pr_merge):
    base, head = tested_pr_merge()
    # The old ancestry shortcut rejects this real, correctly tested merge.
    import subprocess
    assert subprocess.run(["git", "merge-base", "--is-ancestor", base, head]).returncode == 1
    receipt = queue.record_receipt()
    assert receipt["selection_exact"] is True
    assert queue.receipt_matches(receipt, {"repository": receipt["repository"],
                                "base": base, "tree": receipt["tree"]},
                                {"run": 5, "attempt": 2, "number": 1, "head": head})


def test_renamed_files_reuse_only_with_both_original_and_new_paths(tested_pr_merge, monkeypatch):
    tested_pr_merge(rename=True)
    assert queue.record_receipt()["selection_exact"] is True
    import os
    Path(os.environ["QUEUE_SELECTION_FILE"]).write_text(json.dumps('["renamed.txt"]'))
    assert queue.record_receipt()["selection_exact"] is False


def test_destination_only_paths_do_not_prevent_tested_merge_reuse(tested_pr_merge):
    tested_pr_merge("destination.txt")
    assert queue.record_receipt()["selection_exact"] is True


@pytest.mark.parametrize("key,value", [
    ("QUEUE_SELECTION_FILES", ""), ("QUEUE_SELECTION_FILES", "not json"),
    ("QUEUE_SELECTION_FILES", "{}"), ("QUEUE_SELECTION_FILES", "[]"),
    ("QUEUE_SELECTION_FILES", '["wrong.txt"]'),
    ("QUEUE_SELECTION_FILES", '["old.txt", "shared.txt"]'),
    ("QUEUE_SELECTION_FILES", '[null]'), ("QUEUE_SELECTION_FILES", '["line\\nname"]'),
    ("QUEUE_SELECTION_FILES", '["' + "x" * 500_000 + '"]'),
    ("QUEUE_AUTH_HEALTH_ONLY", "true"), ("QUEUE_AUTH_HEALTH_ONLY", ""),
    ("QUEUE_LANES_DEFERRED", "true"), ("QUEUE_LANES_DEFERRED", ""),
    ("QUEUE_LANES_DEFERRED", "False"),
], ids=("missing", "malformed", "wrong-shape", "empty", "wrong-path", "rename",
        "null-path", "newline", "oversized", "pr-only-profile", "unknown-profile",
        "database-deferred", "database-unknown", "database-case-mismatch"))
def test_missing_ambiguous_or_pr_only_selection_is_not_reusable(tested_pr_merge, monkeypatch, key, value):
    tested_pr_merge()
    if key == "QUEUE_SELECTION_FILES":
        import os
        Path(os.environ["QUEUE_SELECTION_FILE"]).write_text(json.dumps(value))
    else:
        monkeypatch.setenv(key, value)
    assert queue.record_receipt()["selection_exact"] is False


def test_event_base_must_be_actual_tested_merge_parent(tested_pr_merge, monkeypatch):
    _, head = tested_pr_merge()
    import os
    event = Path(os.environ["GITHUB_EVENT_PATH"])
    value = json.loads(event.read_text())
    value["pull_request"]["base"]["sha"] = head
    event.write_text(json.dumps(value))
    assert queue.record_receipt()["selection_exact"] is False


def test_queue_selection_capture_is_wired_without_reclassifying_lanes():
    import yaml

    root = Path(__file__).resolve().parents[2]
    jobs = yaml.safe_load((root / ".github/workflows/ci.yml").read_text())["jobs"]
    preflight = jobs["preflight-checks"]
    selector = next(step for step in preflight["steps"] if step.get("id") == "filter")
    assert selector["with"]["list-files"] == "${{ github.event_name == 'pull_request' && 'json' || 'none' }}"
    assert yaml.safe_load(selector["with"]["filters"])["queue_selection"] == ["**"]
    assert preflight["outputs"]["queue_selection_files"] == "${{ steps.filter.outputs.queue_selection_files }}"
    record = next(step for step in jobs["ci-status"]["steps"]
                  if step.get("name") == "Record tested merge inputs")
    assert record["env"] == {
        "QUEUE_SELECTION_FILE": "${{ runner.temp }}/queue-selection.json",
        "QUEUE_AUTH_HEALTH_ONLY": "${{ needs['preflight-checks'].outputs.auth_health_only }}",
        # test_ci_status_gate_fails_closed.py evaluates this expression.
        "QUEUE_LANES_DEFERRED": record["env"]["QUEUE_LANES_DEFERRED"]}
    assert "!github.event.pull_request.draft" in record["if"]
    assert "${{ toJSON(needs['preflight-checks'].outputs.queue_selection_files) }}" in record["run"]
    assert "<<'HUSSH_QUEUE_SELECTION_JSON'" in record["run"]


def test_superseded_queue_cancellation_preserves_legacy_parallel_groups():
    import yaml

    root = Path(__file__).resolve().parents[2]
    workflow = yaml.safe_load((root / ".github/workflows/queue-validation.yml").read_text())
    concurrency = workflow["concurrency"]
    assert concurrency["cancel-in-progress"] is True
    assert concurrency["group"] == "queue-${{ github.ref }}"
    for job_name in ("admission", "ci-status"):
        authority_step = next(
            step for step in workflow["jobs"][job_name]["steps"]
            if step.get("with", {}).get("path") == ".queue-authority"
        )
        assert authority_step["with"]["ref"] == "${{ github.event.merge_group.base_sha }}"
    policy = json.loads((root / "config/ci-governance.json").read_text())
    assert policy["repository"]["merge_queue_max_entries_to_build"] == 5
    assert policy["repository"]["merge_queue_max_entries_to_merge"] == 5


def test_queue_merge_chain_supports_speculative_stacked_and_batched_settlement():
    # Speculative pos >= 2 at admission: live_base=BASE precedes group_base=FIRST.
    assert queue.queue_merge_chain(BASE, FIRST, SECOND, parents) == [BASE, FIRST, SECOND]
    # Speculative pos >= 2 after pos 1 settles: live_base=FIRST == group_base.
    assert queue.queue_merge_chain(FIRST, FIRST, SECOND, parents) == [FIRST, SECOND]
    # Multi-PR batch after pos 1 settles: group_base=BASE precedes live_base=FIRST.
    assert queue.queue_merge_chain(FIRST, BASE, SECOND, parents) == [BASE, FIRST, SECOND]
    # Out-of-chain destination advance fails closed with Destination advanced.
    def strict_parents(*args):
        commit = args[-1]
        if commit in {FIRST, SECOND}:
            return parents(*args)
        return "0" * 40  # non-merge base commit reached before divergent live_base

    with pytest.raises(queue.Refused, match="Destination advanced"):
        queue.queue_merge_chain("9" * 40, FIRST, SECOND, strict_parents)


def test_parallel_speculative_queue_settles_exact_first_parent_predecessor_prefix(tmp_path, monkeypatch):
    policy = {"main": {"restrict_writes_to_merge_users": True,
                       "merge_users": ["merger"], "protected_pipeline_edit_users": ["owner"]},
              "pr_train": {"review_bypass_users": ["maintainer"]}}
    fingerprint = queue.policy_fingerprint(policy, "dev")
    m1 = {"entry": "e1", "number": 101, "head": HEAD1, "combined": FIRST,
          "requester": "maintainer", "protected_approvals": []}
    m2 = {"entry": "e2", "number": 102, "head": HEAD2, "combined": SECOND,
          "requester": "maintainer", "protected_approvals": []}
    recorded = {"repository": "hushh-labs/hushh-research", "branch": "dev",
                "base": BASE, "head": SECOND, "tree": "f" * 40,
                "members": [m1, m2], "policy_revision": HEAD1,
                "policy_fingerprint": fingerprint}
    observed = {**recorded, "base": FIRST, "members": [m2]}
    v1 = {"number": 101, "head": HEAD1, "run": 11, "attempt": 1}
    v2 = {"number": 102, "head": HEAD2, "run": 12, "attempt": 1}
    receipt = tmp_path / "queue.json"
    receipt.write_text(json.dumps({"state": recorded, "validations": [v1, v2], "reuse": False}))
    monkeypatch.setenv("COMBINED_RESULT", "success")
    with patch.object(sys, "argv", ["queue_combined_result.py", "finish", "--receipt", str(receipt)]), \
         patch.object(queue, "snapshot", return_value=observed), \
         patch.object(queue, "current_validations", return_value=[v2]):
        queue.main()

    # Negative control 1: unrelated destination commit outside predecessor chain is refused.
    unrelated = {**observed, "base": "9" * 40}
    with patch.object(sys, "argv", ["queue_combined_result.py", "finish", "--receipt", str(receipt)]), \
         patch.object(queue, "snapshot", return_value=unrelated), \
         patch.object(queue, "current_validations", return_value=[v2]):
        with pytest.raises(queue.Refused, match="changed"):
            queue.main()

    # Negative control 2: remaining PR validation attempt mutation is refused.
    with patch.object(sys, "argv", ["queue_combined_result.py", "finish", "--receipt", str(receipt)]), \
         patch.object(queue, "snapshot", return_value=observed), \
         patch.object(queue, "current_validations", return_value=[{**v2, "attempt": 2}]):
        with pytest.raises(queue.Refused, match="validation run or attempt changed"):
            queue.main()


def test_api_truncated_release_train_reuses_only_complete_green_matrix():
    state, validation, receipt = receipt_fixture()
    truncated = {**receipt, "selection_exact": False}
    large_paths = [f"hushh-webapp/feature-{index}.tsx" for index in range(3005)]
    full_jobs = [
        {"name": name, "status": "completed", "conclusion": "success", "steps": []}
        for name in sorted(queue.FULL_PR_MATRIX_JOBS)
    ] + [
        {"name": f"Web Unit Contracts ({shard}/3)", "status": "completed", "conclusion": "success"}
        for shard in (1, 2, 3)
    ]

    def fake_read(jobs):
        return lambda path: {"total_count": len(jobs), "jobs": jobs} if "/jobs?" in path else {}

    with patch.object(queue, "git", return_value="\0".join(large_paths)):
        assert queue._api_truncated_full_matrix_reusable(truncated, state, validation, read=fake_read(full_jobs))
        last = next(job for job in full_jobs if job["name"] == "Protocol Database (8/8)")
        for invalid in (
            [job for job in full_jobs if job is not last],
            [*full_jobs, last],
            [*full_jobs, {**last, "name": "Protocol Database (1/4)"}],
        ):
            assert not queue._api_truncated_full_matrix_reusable(
                truncated, state, validation, read=fake_read(invalid)
            )
        # Negative control 1: any skipped or failed matrix lane refuses reuse.
        skipped_ios = [
            {**job, "conclusion": "skipped"} if job["name"] == "iOS Native (Xcode)" else job
            for job in full_jobs
        ]
        assert not queue._api_truncated_full_matrix_reusable(truncated, state, validation, read=fake_read(skipped_ios))
        without_export = [job for job in full_jobs if job["name"] != "iOS Web Export (Linux)"]
        assert len(without_export) == len(full_jobs) - 1
        assert not queue._api_truncated_full_matrix_reusable(truncated, state, validation, read=fake_read(without_export))
        # Negative control 2: failed unit shard refuses reuse.
        failed_shard = [
            {**job, "conclusion": "failure"} if job["name"] == "Web Unit Contracts (2/3)" else job
            for job in full_jobs
        ]
        assert not queue._api_truncated_full_matrix_reusable(truncated, state, validation, read=fake_read(failed_shard))
        # Negative control 3: tree mismatch refuses reuse.
        assert not queue._api_truncated_full_matrix_reusable(
            {**truncated, "tree": SECOND}, state, validation, read=fake_read(full_jobs)
        )

    # Negative control 4: ordinary (<3,000-file) PRs never bypass exact selection.
    with patch.object(queue, "git", return_value="hushh-webapp/only-one.tsx\0"):
        assert not queue._api_truncated_full_matrix_reusable(truncated, state, validation, read=fake_read(full_jobs))

    # Negative control 5: auth-health path impact requires the Governance auth-health step.
    with_auth_health = large_paths + ["deploy/observability/auth_health_job.py"]
    with patch.object(queue, "git", return_value="\0".join(with_auth_health)):
        assert not queue._api_truncated_full_matrix_reusable(truncated, state, validation, read=fake_read(full_jobs))
        jobs_with_auth_step = [
            {**job, "steps": [{"name": "Run exact auth-health contracts", "conclusion": "success"}]}
            if job["name"] == "Governance"
            else job
            for job in full_jobs
        ]
        assert queue._api_truncated_full_matrix_reusable(
            truncated, state, validation, read=fake_read(jobs_with_auth_step)
        )


def test_api_truncated_release_train_reuses_verified_cloudbuild_matrix_and_fails_closed():
    state, validation, receipt = receipt_fixture()
    truncated = {**receipt, "selection_exact": False}
    large_paths = [f"hushh-webapp/feature-{index}.tsx" for index in range(3005)]

    cb_jobs_inventory = []
    for name in sorted(queue.FULL_PR_MATRIX_JOBS):
        conclusion = "skipped" if name in queue.CLOUDBUILD_MIRRORED_JOB_IDS else "success"
        cb_jobs_inventory.append(
            {"name": name, "status": "completed", "conclusion": conclusion, "steps": []}
        )
    cb_jobs_inventory.append(
        {"name": queue.CLOUDBUILD_COORDINATOR_JOB, "status": "completed", "conclusion": "success", "steps": []}
    )
    for shard in (1, 2, 3):
        cb_jobs_inventory.append(
            {"name": f"Web Unit Contracts ({shard}/3)", "status": "completed", "conclusion": "skipped"}
        )

    artifact_name = f"cloudbuild-telemetry-{validation['run']}-{validation['attempt']}"
    valid_artifacts = [{"name": artifact_name, "expired": False, "id": 999}]
    valid_cb_jobs = {job_id: "success" for job_id in sorted(queue.CLOUDBUILD_FULL_MATRIX_JOB_IDS)}
    valid_cb_lanes = {
        job_id: "success"
        for job_id in sorted(queue.CLOUDBUILD_FULL_MATRIX_JOB_IDS)
        if job_id != "web-full-suite-check"
    }
    for shard in ("1/3", "2/3", "3/3"):
        valid_cb_lanes[f"web-full-suite-check@{shard}"] = "success"
    valid_payload = {
        "mode": "cloudbuild",
        "event": "pull_request",
        "sha": HEAD1,
        "base_sha": state["base"],
        "jobs": valid_cb_jobs,
        "lanes": valid_cb_lanes,
        "telemetry": None,
    }

    def fake_read(jobs, artifacts=None):
        rows = valid_artifacts if artifacts is None else artifacts

        def _reader(path):
            if "/jobs?" in path:
                return {"total_count": len(jobs), "jobs": jobs}
            if "/artifacts?" in path:
                return {"total_count": len(rows), "artifacts": rows}
            return {}

        return _reader

    def fake_artifact(payload):
        raw = json.dumps(payload).encode("utf-8")
        return lambda _repo, _row: raw

    with patch.object(queue, "git", return_value="\0".join(large_paths)):
        # Positive control: verified Cloud Build full-matrix verdict artifact allows reuse.
        assert queue._api_truncated_full_matrix_reusable(
            truncated,
            state,
            validation,
            read=fake_read(cb_jobs_inventory),
            read_artifact=fake_artifact(valid_payload),
        )

        # Negative control 1: missing or expired telemetry artifact refuses reuse.
        assert not queue._api_truncated_full_matrix_reusable(
            truncated,
            state,
            validation,
            read=fake_read(cb_jobs_inventory, artifacts=[]),
            read_artifact=fake_artifact(valid_payload),
        )
        assert not queue._api_truncated_full_matrix_reusable(
            truncated,
            state,
            validation,
            read=fake_read(cb_jobs_inventory, artifacts=[{**valid_artifacts[0], "expired": True}]),
            read_artifact=fake_artifact(valid_payload),
        )

        # Negative control 2: shadow mode, wrong event, or mismatched base_sha refuses reuse.
        for mutated in (
            {**valid_payload, "mode": "shadow"},
            {**valid_payload, "event": "merge_group"},
            {**valid_payload, "base_sha": SECOND},
        ):
            assert not queue._api_truncated_full_matrix_reusable(
                truncated,
                state,
                validation,
                read=fake_read(cb_jobs_inventory),
                read_artifact=fake_artifact(mutated),
            )

        # Negative control 3: missing or failed mirrored Cloud Build job or unit shard refuses reuse.
        missing_db8 = {
            **valid_payload,
            "jobs": {k: v for k, v in valid_cb_jobs.items() if k != "protocol-database-check-eight"},
        }
        failed_shard = {
            **valid_payload,
            "lanes": {**valid_cb_lanes, "web-full-suite-check@2/3": "failure"},
        }
        missing_unit_lanes = {
            **valid_payload,
            "lanes": {k: v for k, v in valid_cb_lanes.items() if not k.startswith("web-full-suite-check")},
        }
        for mutated in (missing_db8, failed_shard, missing_unit_lanes):
            assert not queue._api_truncated_full_matrix_reusable(
                truncated,
                state,
                validation,
                read=fake_read(cb_jobs_inventory),
                read_artifact=fake_artifact(mutated),
            )

        # Negative control 4: failed Cloud Build coordinator, skipped iOS, or failed mirrored GitHub job refuses reuse.
        for job_name, bad_conclusion in (
            (queue.CLOUDBUILD_COORDINATOR_JOB, "failure"),
            (queue.CLOUDBUILD_COORDINATOR_JOB, "skipped"),
            ("iOS Native (Xcode)", "skipped"),
            ("Web Core (Next.js)", "failure"),
        ):
            bad_jobs = [
                {**job, "conclusion": bad_conclusion} if job["name"] == job_name else job
                for job in cb_jobs_inventory
            ]
            assert not queue._api_truncated_full_matrix_reusable(
                truncated,
                state,
                validation,
                read=fake_read(bad_jobs),
                read_artifact=fake_artifact(valid_payload),
            )

    # Negative control 5: auth-health path impact fails closed without verified auth_health proof.
    with_auth_health = large_paths + ["deploy/observability/auth_health_job.py"]
    with patch.object(queue, "git", return_value="\0".join(with_auth_health)):
        assert not queue._api_truncated_full_matrix_reusable(
            truncated,
            state,
            validation,
            read=fake_read(cb_jobs_inventory),
            read_artifact=fake_artifact(valid_payload),
        )
        assert not queue._api_truncated_full_matrix_reusable(
            truncated,
            state,
            validation,
            read=fake_read(cb_jobs_inventory),
            read_artifact=fake_artifact({**valid_payload, "auth_health": False}),
        )
        assert queue._api_truncated_full_matrix_reusable(
            truncated,
            state,
            validation,
            read=fake_read(cb_jobs_inventory),
            read_artifact=fake_artifact({**valid_payload, "auth_health": True}),
        )

    # Consolidated Preflight Checks requires both named verdict steps to succeed.
    merged_jobs = [
        job for job in cb_jobs_inventory if job["name"] not in queue.SPLIT_PREFLIGHT_JOBS
    ] + [
        {
            "name": queue.PREFLIGHT_CHECKS_JOB,
            "status": "completed",
            "conclusion": "success",
            "steps": [
                {"name": name, "conclusion": "success"}
                for name in queue.PREFLIGHT_CHECKS_STEPS
            ],
        }
    ]
    with patch.object(queue, "git", return_value="\0".join(large_paths)):
        assert queue._api_truncated_full_matrix_reusable(
            truncated,
            state,
            validation,
            read=fake_read(merged_jobs),
            read_artifact=fake_artifact(valid_payload),
        )
        for bad_steps in (
            [],
            [{"name": queue.PREFLIGHT_CHECKS_STEPS[0], "conclusion": "success"}],
            [
                {"name": queue.PREFLIGHT_CHECKS_STEPS[0], "conclusion": "success"},
                {"name": queue.PREFLIGHT_CHECKS_STEPS[1], "conclusion": "skipped"},
            ],
        ):
            mutated_jobs = [
                {**job, "steps": bad_steps} if job["name"] == queue.PREFLIGHT_CHECKS_JOB else job
                for job in merged_jobs
            ]
            assert not queue._api_truncated_full_matrix_reusable(
                truncated,
                state,
                validation,
                read=fake_read(mutated_jobs),
                read_artifact=fake_artifact(valid_payload),
            )

    # Negative control 6: ordinary (<3,000-file) PRs never bypass exact selection even with Cloud Build.
    with patch.object(queue, "git", return_value="hushh-webapp/only-one.tsx\0"):
        assert not queue._api_truncated_full_matrix_reusable(
            truncated,
            state,
            validation,
            read=fake_read(cb_jobs_inventory),
            read_artifact=fake_artifact(valid_payload),
        )


def test_fork_validation_run_matches_only_unique_exact_server_verified_pr():
    repo = "hushh-labs/hushh-research"
    fork_repo = "BryanZaneee/hushh-research"
    branch_name = "feat/eslint-boundary"
    expected_query = (
        f"repos/{repo}/pulls?state=all&head=BryanZaneee:feat%2Feslint-boundary&per_page=100"
    )
    base_state = {
        "repository": repo,
        "branch": "dev",
        "members": [{"number": 10411, "head": HEAD1}],
    }
    base_run = {
        "id": 47155,
        "path": ".github/workflows/ci.yml",
        "name": "PR Validation",
        "event": "pull_request",
        "head_sha": HEAD1,
        "head_branch": branch_name,
        "head_repository": {"full_name": fork_repo, "owner": {"login": "BryanZaneee"}, "fork": True},
        "status": "completed",
        "conclusion": "success",
        "created_at": "2026-12-03T16:49:35Z",
        "run_started_at": "2026-12-03T16:49:35Z",
        "updated_at": "2026-12-03T16:55:00Z",
        "run_attempt": 1,
        "pull_requests": [],
    }
    base_pr = {
        "number": 10411,
        "state": "open",
        "created_at": "2026-12-03T14:42:03Z",
        "closed_at": None,
        "head": {"sha": HEAD1, "ref": branch_name, "repo": {"full_name": fork_repo}},
        "base": {"ref": "dev", "repo": {"full_name": repo}},
    }
    owner = queue._module("verify-queue-entry-reuses-pr-validation.py", "fork_validation_owner")

    def invoke(state, run, pulls_rows, *, expect_pulls_query=True):
        seen_pulls = []

        def read(path):
            if "/runs?" in path:
                return {"total_count": 1, "workflow_runs": [run]}
            if "/jobs?" in path:
                return {"total_count": 1, "jobs": [{"name": "CI Status Gate", "conclusion": "success"}]}
            if "/pulls?" in path:
                seen_pulls.append(path)
                return pulls_rows
            return run

        with patch.object(queue, "_module", return_value=owner):
            result = queue.current_validations(state, read=read)
        if expect_pulls_query:
            assert seen_pulls == [expected_query]
        return result

    assert invoke(base_state, base_run, [base_pr]) == [
        {"number": 10411, "head": HEAD1, "run": 47155, "attempt": 1}
    ]

    # A prior closed PR on the same fork branch (for example fork:main) strictly
    # before run creation with a different commit SHA stays allowed.
    prior_merged = {
        "number": 9001,
        "state": "closed",
        "created_at": "2026-11-01T10:00:00Z",
        "closed_at": "2026-11-02T10:00:00Z",
        "head": {"sha": HEAD2, "ref": branch_name, "repo": {"full_name": fork_repo}},
        "base": {"ref": "dev", "repo": {"full_name": repo}},
    }
    assert invoke(base_state, base_run, [base_pr, prior_merged])[0]["number"] == 10411

    adversarial_cases = [
        ("same_repo_empty_pulls", base_state, {**base_run, "head_repository": {"full_name": repo, "owner": {"login": "hushh-labs"}}}, [base_pr]),
        ("deleted_fork", base_state, {**base_run, "head_repository": None}, [base_pr]),
        ("owner_prefix_mismatch", base_state, {**base_run, "head_repository": {"full_name": fork_repo, "owner": {"login": "other"}}}, [base_pr]),
        ("wrong_base_branch", base_state, base_run, [{**base_pr, "base": {"ref": "main", "repo": {"full_name": repo}}}]),
        ("missing_state_branch", {"repository": repo, "members": [{"number": 10411, "head": HEAD1}]}, base_run, [base_pr]),
        ("competing_open_pr", base_state, base_run, [base_pr, {**base_pr, "number": 10499, "base": {"ref": "main", "repo": {"full_name": repo}}}]),
        ("closed_after_run_created", base_state, base_run, [base_pr, {**prior_merged, "closed_at": "2026-12-03T16:49:35Z"}]),
        ("closed_same_head_sha", base_state, base_run, [base_pr, {**prior_merged, "head": {**prior_merged["head"], "sha": HEAD1}}]),
        ("pr_opened_after_run", base_state, base_run, [{**base_pr, "created_at": "2026-12-03T16:49:36Z"}]),
        ("truncated_pulls_page", base_state, base_run, [base_pr] + [prior_merged] * 99),
        ("branch_traversal", base_state, {**base_run, "head_branch": "feat/../bad"}, [base_pr]),
        ("branch_query_injection", base_state, {**base_run, "head_branch": "feat?state=open"}, [base_pr]),
    ]
    for label, state, run, rows in adversarial_cases:
        with pytest.raises(queue.Refused, match="Validation run does not identify this queued PR"), \
             patch.object(queue, "_module", return_value=owner):
            def fail_read(path, _run=run, _rows=rows, _label=label):
                if "/runs?" in path:
                    return {"total_count": 1, "workflow_runs": [_run]}
                if "/jobs?" in path:
                    return {"total_count": 1, "jobs": [{"name": "CI Status Gate", "conclusion": "success"}]}
                if "/pulls?" in path:
                    if _label in {"same_repo_empty_pulls", "deleted_fork", "owner_prefix_mismatch",
                                  "missing_state_branch", "branch_traversal", "branch_query_injection"}:
                        pytest.fail(f"{_label} should fail before calling pulls API")
                    return _rows
                return _run

            queue.current_validations(state, read=fail_read)


# Real Dev queue evidence, run 50038290712 (PR 11081), 2026-12-17. The finish
# recheck began while Dev was fcfca273; PRs 11213 and 11163 landed at 12:16:52
# while the Main permission run waited for a runner, so the permission decision
# was taken against 86303a8e, a later commit on this group's own chain.
DEV_BEFORE = "fcfca273a42eb4c56f39d7129033e0d40bfcb6d8"
M_11213 = "9c11486892bdaffb57b5c2fd6c88f836705e4aa7"
M_11163 = "86303a8e8f358a6e21c6a5cabe62f2cdebbd0d09"
M_11081 = "8e98cb339d4145472a2b5b818b9e3ec0bbf32a75"
REAL_PARENTS = {
    M_11081: f"{M_11163} eabf8c90d30e043e47f01e368a5b21b3dce3d3dd",
    M_11163: f"{M_11213} e3df08128de1a6b357bc941fd98be5975a389d8b",
    M_11213: f"{DEV_BEFORE} 8b74e392b31dba708e147edde18ddb0276c67228",
}
QUEUE_REF = f"refs/heads/gh-readonly-queue/dev/pr-11081-{M_11163}"


def real_entry(number, head, entry_id):
    row = entry(number, head, requester="Roopmann30")
    row["id"] = entry_id
    row["pullRequest"].update(baseRefName="dev", reviewDecision=None, author={"login": "Roopmann30"})
    return row


REAL_ENTRIES = [
    real_entry(11213, "8b74e392b31dba708e147edde18ddb0276c67228", "MQE_11213"),
    real_entry(11163, "e3df08128de1a6b357bc941fd98be5975a389d8b", "MQE_11163"),
    real_entry(11081, "eabf8c90d30e043e47f01e368a5b21b3dce3d3dd", "MQE_lQDOQkAAOM8AAAABXJU-784ABPslzgT_yIo"),
]
REAL_DECISION = {
    "repository": "hushh-labs/hushh-research", "branch": "dev", "base": M_11163, "head": M_11081,
    "members": [{"entry": "MQE_lQDOQkAAOM8AAAABXJU-784ABPslzgT_yIo", "requester": "Roopmann30",
                 "number": 11081, "head": "eabf8c90d30e043e47f01e368a5b21b3dce3d3dd",
                 "combined": M_11081, "author": "Roopmann30", "review": None,
                 "approval_source": "maintainer_queue_request", "current_head_reviewers": [],
                 "protected_approvals": []}],
}


def run_real_snapshot(destinations, decision=REAL_DECISION, authority_error=None):
    import github_team_authority as team

    heads = iter(destinations)
    last = [None]

    def check_output(args, **_):
        args = args[1:]
        if args[:2] == ["ls-remote", "origin"] and args[2] == QUEUE_REF:
            return f"{M_11081}\t{QUEUE_REF}\n"
        if args[:2] == ["ls-remote", "origin"] and args[2] == "refs/heads/dev":
            last[0] = next(heads, last[0])
            return f"{last[0]}\trefs/heads/dev\n"
        if args[:3] == ["show", "-s", "--format=%P"]:
            return REAL_PARENTS[args[3]] + "\n"
        if args == ["rev-parse", "HEAD^{tree}"]:
            return "f" * 40
        raise AssertionError(args)

    group = {"base_sha": M_11163, "head_sha": M_11081, "head_ref": QUEUE_REF}
    policy = {"authorization": {"native_teams": True}, "main": {"restrict_writes_to_merge_users": True}}
    request = (patch.object(team, "request_queue_authority", side_effect=authority_error)
               if authority_error else
               patch.object(team, "request_queue_authority", return_value=copy.deepcopy(decision)))
    with patch.object(queue.subprocess, "check_output", side_effect=check_output), \
         patch.object(queue, "event_context", return_value=("hushh-labs/hushh-research", "dev", group)), \
         patch.object(queue, "queue_entries", return_value=copy.deepcopy(REAL_ENTRIES)), \
         patch.object(queue, "authority_policy", return_value=(HEAD1, policy)), request:
        return queue.snapshot()


def test_finish_settles_predecessors_that_land_during_the_permission_wait():
    # Before the fix this refused with "Main merge permission does not match
    # this combined source" and GitHub ejected PR 11081 (failed_checks).
    state = run_real_snapshot([DEV_BEFORE, M_11163])
    assert state["base"] == M_11163
    assert state["head"] == M_11081
    assert state["members"] == REAL_DECISION["members"]
    # The admission receipt recorded all three members from DEV_BEFORE; the
    # finish comparison accepts exactly that settled predecessor prefix.
    recorded = {**state, "base": DEV_BEFORE, "members": [
        {"combined": M_11213}, {"combined": M_11163}, *REAL_DECISION["members"]]}
    assert queue.settled_queue_state(recorded, state)


@pytest.mark.parametrize("field", ["entry", "requester", "head", "author", "review", "number"])
def test_early_permission_cannot_replace_live_member_fields(field):
    stale = copy.deepcopy(REAL_DECISION)
    stale["members"][0][field] = "changed"
    with pytest.raises(queue.Refused, match="current queue members"):
        run_real_snapshot([M_11163], decision=stale)


def test_early_permission_predating_consumer_requires_exact_landed_prefix(monkeypatch):
    monkeypatch.setenv("QUEUE_ADMISSION_RUN_ID", "42")
    decision = {**REAL_DECISION, "base": DEV_BEFORE, "members": [
        {"combined": M_11213}, {"combined": M_11163}, *REAL_DECISION["members"]]}
    assert run_real_snapshot([M_11163], decision=decision)["members"] == REAL_DECISION["members"]
    decision["members"][0]["combined"] = "e" * 40
    with pytest.raises(queue.Refused, match="combined source"):
        run_real_snapshot([M_11163], decision=decision)


def test_finish_without_destination_motion_is_unchanged():
    state = run_real_snapshot([M_11163])
    assert state["base"] == M_11163
    assert state["members"] == REAL_DECISION["members"]


@pytest.mark.parametrize("after", ["9" * 40, DEV_BEFORE[:-1] + "0", M_11081])
def test_destination_moving_off_the_group_chain_still_refuses(after):
    with pytest.raises(queue.Refused, match="Destination advanced"):
        run_real_snapshot([DEV_BEFORE, after])


def test_destination_settling_backwards_still_refuses():
    with pytest.raises(queue.Refused, match="Destination advanced"):
        run_real_snapshot([M_11163, M_11213])


@pytest.mark.parametrize("change", [
    {"head": "e" * 40},
    {"base": M_11081},
    {"branch": "uat"},
])
def test_settled_base_keeps_exact_head_and_member_binding(change):
    with pytest.raises(queue.Refused, match="Main merge permission does not match"):
        run_real_snapshot([DEV_BEFORE, M_11163], decision={**REAL_DECISION, **change})


def test_missing_approval_is_still_refused_after_settlement():
    from github_security_authority import Refused as AuthorityRefused

    with pytest.raises(AuthorityRefused, match="approval"):
        run_real_snapshot([DEV_BEFORE, M_11163],
                          authority_error=AuthorityRefused("Queued PR lacks a current approval"))


def superseded_main(tmp_path, monkeypatch, ls_remote, cancel_rc=0, error=None):
    import subprocess

    monkeypatch.setenv("GITHUB_RUN_ID", "50034375946")
    monkeypatch.setenv("GITHUB_REPOSITORY", "hushh-labs/hushh-research")
    calls = []

    def run(args, **_):
        calls.append(args)
        if args[:3] == ["git", "ls-remote", "--exit-code"]:
            return ls_remote
        if args[:2] == ["gh", "api"]:
            return subprocess.CompletedProcess(args, cancel_rc, "", "")
        raise AssertionError(args)

    group = {"base_sha": M_11163, "head_sha": M_11081, "head_ref": QUEUE_REF}
    error = error or queue.Refused("Queue group changed during validation")
    with patch.object(sys, "argv", ["queue_combined_result.py", "finish", "--receipt", str(tmp_path / "r")]), \
         patch.object(queue, "snapshot", side_effect=error), \
         patch.object(queue, "event_context", return_value=("hushh-labs/hushh-research", "dev", group)), \
         patch.object(queue.subprocess, "run", side_effect=run), \
         patch.object(queue.time, "sleep") as sleep:
        with pytest.raises(type(error)):
            queue.main()
    cancels = [c for c in calls if c[:2] == ["gh", "api"]]
    return cancels, sleep


def test_replaced_queue_group_cancels_itself_instead_of_failing(tmp_path, monkeypatch):
    import subprocess

    for ls_remote in (subprocess.CompletedProcess([], 2, "", ""),
                      subprocess.CompletedProcess([], 0, f"{'1' * 40}\t{QUEUE_REF}\n", "")):
        cancels, sleep = superseded_main(tmp_path, monkeypatch, ls_remote)
        assert cancels == [["gh", "api", "--method", "POST",
                            "repos/hushh-labs/hushh-research/actions/runs/50034375946/cancel"]]
        # If cancellation does not take effect, the refusal still stands.
        sleep.assert_called_once_with(queue.SUPERSEDED_CANCEL_WAIT_SECONDS)


def test_current_or_unknown_queue_group_keeps_the_refusal(tmp_path, monkeypatch):
    import subprocess

    for ls_remote in (subprocess.CompletedProcess([], 0, f"{M_11081}\t{QUEUE_REF}\n", ""),
                      subprocess.CompletedProcess([], 128, "", "network unreachable"),
                      subprocess.CompletedProcess([], 0, "", "")):
        cancels, sleep = superseded_main(
            tmp_path, monkeypatch, ls_remote,
            error=queue.Refused("Queued PR lacks a current approval"))
        assert cancels == [] and not sleep.called


def test_failed_cancel_request_keeps_the_refusal(tmp_path, monkeypatch):
    import subprocess

    cancels, sleep = superseded_main(tmp_path, monkeypatch, subprocess.CompletedProcess([], 2, "", ""),
                                     cancel_rc=1)
    assert len(cancels) == 1 and not sleep.called


def test_gate_rerun_downloads_the_admission_attempt_receipt():
    import yaml

    root = Path(__file__).resolve().parents[2]
    workflow = yaml.safe_load((root / ".github/workflows/queue-validation.yml").read_text())
    admission = workflow["jobs"]["admission"]
    upload = next(s for s in admission["steps"] if "upload-artifact" in s.get("uses", ""))
    assert admission["outputs"]["inputs_artifact"] == upload["with"]["name"]
    download = next(s for s in workflow["jobs"]["ci-status"]["steps"]
                    if "download-artifact" in s.get("uses", ""))
    assert download["with"]["name"] == "${{ needs.admission.outputs.inputs_artifact }}"
    gate = workflow["jobs"]["ci-status"]["steps"][0]["run"]
    assert 'test "$ADMISSION" = success' in gate
    import github_team_authority as team
    for job in ("admission", "ci-status"):
        assert workflow["jobs"][job]["timeout-minutes"] * 60 > team.AUTHORITY_WAIT_SECONDS + 300


@pytest.mark.parametrize("deferred,reusable_expected", [("false", True), ("true", False)])
def test_pr_run_that_deferred_a_lane_is_never_queue_or_admin_proof(
        tested_pr_merge, monkeypatch, deferred, reusable_expected):
    """reusable() backs both queue reuse and owner admin-merge; a deferred run fails both."""
    base, head = tested_pr_merge()
    monkeypatch.setenv("QUEUE_LANES_DEFERRED", deferred)
    receipt = queue.record_receipt()
    assert receipt["selection_exact"] is reusable_expected
    import release_artifact_receipts
    monkeypatch.setattr(release_artifact_receipts, "immutable_archive", lambda *a, **k: b"archive")
    monkeypatch.setattr(release_artifact_receipts, "_status_bytes",
                        lambda archive, name: json.dumps(receipt).encode())
    name = f"ci-combined-inputs-{receipt['run']}-{receipt['attempt']}"
    artifacts = {"total_count": 1, "artifacts": [{"name": name, "expired": False}]}

    def read(path):
        assert path.endswith("/artifacts?per_page=100"), path
        return artifacts

    state = {"repository": receipt["repository"], "base": base, "tree": receipt["tree"]}
    validation = {"run": receipt["run"], "attempt": receipt["attempt"], "number": 1, "head": head}
    reasons = []
    assert queue.reusable(state, [validation], read=read, reasons=reasons) is reusable_expected
    if not reusable_expected:
        assert reasons == ["narrowed_or_affected_ci_requires_full_run"]


def test_owner_admin_refuses_narrowed_or_affected_ci_receipt_and_accepts_exact(
    tmp_path, monkeypatch
):
    # Reason: guards owner direct merge so affected-only or narrowed dev PR runs can never land without a full run.
    from types import SimpleNamespace
    import prepared_branch_governance as prepared
    import github_team_authority as team
    import release_artifact_receipts

    repository = "hushh-labs/hushh-research"
    policy = json.loads(
        (Path(__file__).resolve().parents[2] / "config/ci-governance.json").read_text()
    )
    policy["authorization"] = {
        "native_teams": True,
        "owner_ring_ceiling_users": ["synthetic-owner"],
        "owner_ring_teams": ["pipeline-editors", "deploy-production"],
    }
    policy = team.project_policy(policy, {slug: ["synthetic-owner"] for slug in team.TEAM_IDS})
    actor = "synthetic-owner"
    pr = {
        "state": "open",
        "draft": False,
        "head": {"sha": HEAD1, "repo": {"full_name": repository}},
        "base": {"ref": "dev", "sha": BASE},
        "user": {"login": actor},
    }
    governance = SimpleNamespace(reconcile_owner_admin_ruleset=lambda p, **kw: None)
    guard = SimpleNamespace(
        resolve_allowed_users=lambda p: p["protected_pipeline_edit_users"],
        uncontested_reviews=lambda *a, **kw: None,
    )
    modules = {
        "apply-governance.py": governance,
        "verify-protected-pipeline-edits.py": guard,
        "prepared_branch_governance.py": prepared,
    }
    threads = {
        "data": {
            "repository": {
                "pullRequest": {
                    "reviewThreads": {
                        "totalCount": 0,
                        "pageInfo": {"hasNextPage": False},
                        "nodes": [],
                    }
                }
            }
        }
    }
    validation = {"number": 8891, "head": HEAD1, "run": 42, "attempt": 1}
    artifact_name = "ci-combined-inputs-42-1"

    def run_owner_snapshot(
        *, selection_exact: bool, diff_paths: list[str], jobs: list[dict] | None = None
    ):
        receipt = {
            "version": 2,
            "repository": repository,
            "event": "pull_request",
            "run": 42,
            "attempt": 1,
            "pr": 8891,
            "head": HEAD1,
            "base": BASE,
            "tree": FIRST,
            "selection_exact": selection_exact,
            "level": "focused",
            "result": "success",
        }
        monkeypatch.setattr(
            release_artifact_receipts, "immutable_archive", lambda *a, **k: b"archive"
        )
        monkeypatch.setattr(
            release_artifact_receipts,
            "_status_bytes",
            lambda archive, name: json.dumps(receipt).encode(),
        )
        artifacts = {"total_count": 1, "artifacts": [{"name": artifact_name, "expired": False}]}
        api_responses = [
            {"login": actor},
            pr,
            {"object": {"sha": BASE}},
            artifacts,
        ]
        if jobs is not None:
            api_responses.append({"total_count": len(jobs), "jobs": jobs})

        def fake_git(*args):
            if args[0] == "show":
                return json.dumps(policy)
            if args[0] == "diff":
                return "\0".join(diff_paths)
            return FIRST

        with (
            patch.object(queue, "api", side_effect=api_responses),
            patch.object(team, "local_policy", return_value=policy),
            patch.object(queue, "git", side_effect=fake_git),
            patch.object(queue, "authority_policy", return_value=(BASE, policy)),
            patch.object(queue, "_module", side_effect=lambda name, *_: modules[name]),
            patch.object(queue, "current_validations", return_value=[validation]),
            patch.object(
                queue.subprocess, "run", return_value=SimpleNamespace(returncode=0)
            ) as subproc,
            patch.object(queue.subprocess, "check_output", return_value=json.dumps(threads)),
        ):
            return queue.owner_admin_snapshot(8891, HEAD1), subproc

    # 1. Ordinary (<3,000 files) affected-only backend PR receipt is refused with plain full-run message.
    with pytest.raises(queue.Refused, match="full CI run.*narrowed/affected-only"):
        run_owner_snapshot(
            selection_exact=False,
            diff_paths=[
                "consent-protocol/scripts/test-ci.manifest.txt",
                "consent-protocol/tests/test_new.py",
            ],
        )

    # 2. owner_admin_merge(apply=True) refuses before issuing any merge API call.
    with (
        patch.object(
            queue,
            "owner_admin_snapshot",
            side_effect=queue.Refused(
                "Owner direct merge requires a full CI run; this head ran narrowed/affected-only tests"
            ),
        ),
        patch.object(queue.subprocess, "run") as write,
    ):
        with pytest.raises(queue.Refused, match="full CI run"):
            queue.owner_admin_merge(8891, HEAD1, tmp_path / "receipt.json", apply=True)
        write.assert_not_called()

    # 3. Even on >=3,000 files, an affected-only backend run (shards 2/3, 3/3, 2/8..8/8 skipped) is refused.
    large_paths = [f"consent-protocol/tests/file-{i}.py" for i in range(3005)]
    affected_jobs = [
        {
            "name": name,
            "status": "completed",
            "conclusion": "skipped"
            if name in {"Protocol (Python) (2/3)", "Protocol (Python) (3/3)"}
            or (name.startswith("Protocol Database (") and name != "Protocol Database (1/8)")
            else "success",
            "steps": [],
        }
        for name in sorted(queue.FULL_PR_MATRIX_JOBS)
    ] + [
        {"name": f"Web Unit Contracts ({shard}/3)", "status": "completed", "conclusion": "success"}
        for shard in (1, 2, 3)
    ]
    with pytest.raises(queue.Refused, match="full CI run.*narrowed/affected-only"):
        run_owner_snapshot(selection_exact=False, diff_paths=large_paths, jobs=affected_jobs)

    # 4. Exact full-suite receipt (selection_exact=True) is still accepted cleanly.
    proof, _ = run_owner_snapshot(
        selection_exact=True,
        diff_paths=[
            "consent-protocol/scripts/test-ci.manifest.txt",
            "consent-protocol/tests/test_new.py",
        ],
    )
    assert proof["state"]["branch"] == "dev" and proof["state"]["tree"] == FIRST

    # 5. Stale base/tree alongside selection_exact=False still reports combined_inputs_differ (not narrowed).
    stale_receipt = {
        "version": 2,
        "repository": repository,
        "event": "pull_request",
        "run": 42,
        "attempt": 1,
        "pr": 8891,
        "head": HEAD1,
        "base": SECOND,
        "tree": FIRST,
        "selection_exact": False,
        "level": "focused",
        "result": "success",
    }
    monkeypatch.setattr(release_artifact_receipts, "immutable_archive", lambda *a, **k: b"archive")
    monkeypatch.setattr(
        release_artifact_receipts,
        "_status_bytes",
        lambda archive, name: json.dumps(stale_receipt).encode(),
    )
    stale_reasons = []
    assert not queue.reusable(
        {"repository": repository, "base": BASE, "tree": FIRST},
        [validation],
        read=lambda _: {"total_count": 1, "artifacts": [{"name": artifact_name, "expired": False}]},
        reasons=stale_reasons,
    )
    assert stale_reasons == ["combined_inputs_differ:base"]


def test_queue_submitter_releases_runner_and_only_passes_the_main_run_id():
    import yaml

    root = Path(__file__).resolve().parents[2]
    jobs = yaml.safe_load((root / ".github/workflows/queue-validation.yml").read_text())["jobs"]
    submitter = jobs["request-admission"]
    assert submitter["permissions"] == {"actions": "write", "contents": "read"}
    assert submitter["outputs"] == {"run_id": "${{ steps.submit.outputs.run_id }}"}
    assert "environment" not in submitter and "secrets." not in str(submitter)
    checkout, submit = submitter["steps"]
    assert checkout["with"]["ref"] == "${{ github.event.merge_group.base_sha }}"
    assert checkout["with"]["persist-credentials"] is False
    assert checkout["with"]["path"] == ".queue-authority"
    assert submit["id"] == "submit"
    assert ".queue-authority/scripts/ci/dispatch_queue_admission.py" in submit["run"]
    admission = jobs["admission"]
    assert admission["needs"] == "request-admission" and "if" not in admission
    plan = next(step for step in admission["steps"] if step.get("id") == "plan")
    assert plan["env"]["QUEUE_ADMISSION_RUN_ID"] == "${{ needs.request-admission.outputs.run_id }}"
    assert "QUEUE_ADMISSION_RUN_ID" not in str(jobs["ci-status"])
    assert jobs["ci-status"]["steps"][-1]["env"]["QUEUE_AUTHORIZATION_PHASE"] == "finish"
    for job in (admission, jobs["ci-status"]):
        combined, base = [step["with"] for step in job["steps"]
                          if step.get("uses", "").startswith("actions/checkout@")]
        assert combined["ref"] == "${{ github.event.merge_group.head_sha }}"
        assert combined["fetch-depth"] == 0
        assert combined["sparse-checkout"] == "/config/ci-governance.json"
        assert "/scripts/ci/" in base["sparse-checkout"].splitlines()
        for inputs in (combined, base):
            assert inputs["sparse-checkout-cone-mode"] is False
            assert inputs["persist-credentials"] is False


def test_queue_jobs_outlast_the_whole_permission_wait():
    # A shorter job limit cuts the wait off and rejects a PR whose permission was still coming.
    import yaml

    import github_team_authority as team

    root = Path(__file__).resolve().parents[2]
    jobs = yaml.safe_load((root / ".github/workflows/queue-validation.yml").read_text())["jobs"]
    setup_seconds = 300
    needed = team.AUTHORITY_QUEUE_WAIT_SECONDS + team.AUTHORITY_WAIT_SECONDS + setup_seconds
    assert jobs["request-admission"]["timeout-minutes"] == 5
    for name in ("admission", "ci-status"):
        assert jobs[name]["timeout-minutes"] * 60 >= needed


# Real Dev queue evidence, 2026-12-18. GitHub lists only OPEN PRs in a workflow
# run's pull_requests. A predecessor the queue merged while a later group's
# Merge permission was inspecting it read back as [], which refused the group
# with "Validation run does not identify this queued PR".
#   Case 1, PR 11310 group e5b5caed (finish, run 50305986885, 13:34:45 to
#   13:35:30): PR 11312 landed at 13:35:22 as 052a18df; its PR Validation run
#   50288063859 now reports pull_requests=[].
#   Case 2, PR 11317 group b7d49e92 (admission, run 50302090341, 13:11:04 to
#   13:12:14): PRs 11307 and 11313 landed at 13:11:35; run 50279763739 for
#   11307 now reports pull_requests=[].
REPO = "hushh-labs/hushh-research"
LANDED = {
    11312: {"head": "29c1cc5aec0962c46f9f2776b35c98c7eb980118",
            "combined": "052a18dfb125b4cd500a8b782d498741ca16fee1",
            "branch": "fix/dev-finance-ux-polish-3-items", "run": 50288063859,
            "run_created": "2026-12-18T11:42:26Z", "pr_created": "2026-12-18T11:42:22Z",
            "merged_at": "2026-12-18T13:35:22Z"},
    11307: {"head": "efd13cc94633647c2b650fbe174ff5dbaf19672c",
            "combined": "c905bbac4317ec34f0cb1b66f2bda310cb6edeb3",
            "branch": "fix/mail-receipt-scan-budget", "run": 50279763739,
            "run_created": "2026-12-18T10:50:19Z", "pr_created": "2026-12-18T10:50:16Z",
            "merged_at": "2026-12-18T13:11:35Z"},
}


def landed_fixture(number):
    fact = LANDED[number]
    member = {"number": number, "head": fact["head"], "combined": fact["combined"]}
    run = {"id": fact["run"], "path": ".github/workflows/ci.yml", "name": "PR Validation",
           "event": "pull_request", "head_sha": fact["head"], "head_branch": fact["branch"],
           "head_repository": {"full_name": REPO, "owner": {"login": "hushh-labs"}},
           "status": "completed", "conclusion": "success", "created_at": fact["run_created"],
           "run_started_at": fact["run_created"], "updated_at": fact["run_created"],
           "run_attempt": 1, "pull_requests": []}
    pr = {"number": number, "state": "closed", "created_at": fact["pr_created"],
          "closed_at": fact["merged_at"], "merged_at": fact["merged_at"],
          "merge_commit_sha": fact["combined"],
          "head": {"sha": fact["head"], "ref": fact["branch"], "repo": {"full_name": REPO}},
          "base": {"ref": "dev", "repo": {"full_name": REPO}}}
    return member, run, pr


def validate_landed(member, run, rows, *, branch="dev"):
    owner = queue._module("verify-queue-entry-reuses-pr-validation.py", "landed_validation_owner")
    state = {"repository": REPO, "branch": branch, "members": [member]}

    def read(path):
        if "/runs?" in path:
            return {"total_count": 1, "workflow_runs": [run]}
        if "/jobs?" in path:
            return {"total_count": 1, "jobs": [{"name": "CI Status Gate", "conclusion": "success"}]}
        if "/pulls?" in path:
            assert path == (f"repos/{REPO}/pulls?state=all&head=hushh-labs:"
                            f"{run['head_branch'].replace('/', '%2F')}&per_page=100"), path
            return rows
        return run

    with patch.object(queue, "_module", return_value=owner):
        return queue.current_validations(state, read=read)


@pytest.mark.parametrize("number", sorted(LANDED))
def test_predecessor_that_landed_during_inspection_keeps_its_own_evidence(number):
    member, run, pr = landed_fixture(number)
    assert validate_landed(member, run, [pr]) == [
        {"number": number, "head": member["head"], "run": run["id"], "attempt": 1}]
    # An older PR from the same branch, closed at another head before the run, stays allowed.
    earlier = {**pr, "number": 9001, "merged_at": None, "merge_commit_sha": "1" * 40,
               "closed_at": "2026-12-01T00:00:00Z", "head": {**pr["head"], "sha": "2" * 40}}
    assert validate_landed(member, run, [pr, earlier])[0]["number"] == number


def _landed_adversarial_cases():
    member, run, pr = landed_fixture(11312)
    return [
        ("still_open_unlisted", member, run, [{**pr, "state": "open", "merged_at": None, "closed_at": None}]),
        ("closed_without_merge", member, run, [{**pr, "merged_at": None}]),
        ("landed_at_another_commit", member, run, [{**pr, "merge_commit_sha": "3" * 40}]),
        ("member_without_group_commit", {k: v for k, v in member.items() if k != "combined"}, run, [pr]),
        ("other_pr_number", {**member, "number": 11399}, run, [pr]),
        ("other_destination", member, run, [{**pr, "base": {"ref": "uat", "repo": {"full_name": REPO}}}]),
        ("other_base_repository", member, run, [{**pr, "base": {"ref": "dev", "repo": {"full_name": "x/y"}}}]),
        ("pr_head_moved", member, run, [{**pr, "head": {**pr["head"], "sha": "4" * 40}}]),
        ("pr_from_other_repository", member, run,
         [{**pr, "head": {**pr["head"], "repo": {"full_name": "evil/hushh-research"}}}]),
        ("pr_opened_after_run", member, run, [{**pr, "created_at": "2026-12-18T11:42:27Z"}]),
        ("competing_open_pr_same_head", member, run,
         [pr, {**pr, "number": 11400, "state": "open", "merged_at": None, "closed_at": None,
               "merge_commit_sha": None, "base": {"ref": "uat", "repo": {"full_name": REPO}}}]),
        ("competing_closed_same_head", member, run,
         [pr, {**pr, "number": 11401, "merged_at": None, "closed_at": "2026-12-18T11:00:00Z"}]),
        ("competing_closed_after_run", member, run,
         [pr, {**pr, "number": 11402, "merged_at": None, "closed_at": "2026-12-18T12:00:00Z",
               "head": {**pr["head"], "sha": "5" * 40}}]),
        ("duplicate_member_row", member, run, [pr, pr]),
        ("truncated_pulls_page", member, run,
         [pr] + [{**pr, "number": 9000 + i, "merged_at": None, "closed_at": "2026-12-01T00:00:00Z",
                  "head": {**pr["head"], "sha": "6" * 40}} for i in range(99)]),
        ("run_owner_mismatch", member,
         {**run, "head_repository": {"full_name": REPO, "owner": {"login": "evil"}}}, [pr]),
        ("deleted_head_repository", member, {**run, "head_repository": None}, [pr]),
        ("branch_query_injection", member, {**run, "head_branch": "fix?state=open"}, [pr]),
    ]


@pytest.mark.parametrize("label,member,run,rows", _landed_adversarial_cases(),
                         ids=[case[0] for case in _landed_adversarial_cases()])
def test_landed_predecessor_proof_refuses_anything_but_its_exact_landing(label, member, run, rows):
    with pytest.raises(queue.Refused, match="does not identify this queued PR"):
        validate_landed(member, run, rows)


def test_landed_proof_needs_a_queue_destination():
    member, run, pr = landed_fixture(11312)
    with pytest.raises(queue.Refused, match="does not identify this queued PR"):
        validate_landed(member, run, [{**pr, "base": {"ref": "feature/x", "repo": {"full_name": REPO}}}],
                        branch="feature/x")


# Case 1 at the Merge permission boundary: authorize_queue read Dev at 211aa04b
# (members 11312, 11310); 11312 landed as 052a18df before the final recheck.
DEV_211 = "211aa04b5e116dc93f26aed9ca61a8f7f3bb2507"
GROUP_11310 = "e5b5caedf5be948de734666cd60f7a6469266128"
QUEUE_11310 = f"gh-readonly-queue/dev/pr-11310-{LANDED[11312]['combined']}"
MEMBERS_11310 = [
    {"number": 11312, "head": LANDED[11312]["head"], "combined": LANDED[11312]["combined"]},
    {"number": 11310, "head": "e31252ae97099d504fab3b6f804824f772ec2d9e", "combined": GROUP_11310},
]


def authorize_real_queue(destination_after, queue_after=GROUP_11310):
    import os

    import github_team_authority as team

    reads = {f"repos/{REPO}/git/ref/heads/{QUEUE_11310}": [GROUP_11310, queue_after],
             f"repos/{REPO}/git/ref/heads/dev": [DEV_211, destination_after]}

    def read(path):
        return {"object": {"sha": reads[path].pop(0)}}

    run = {"head_branch": QUEUE_11310, "head_sha": GROUP_11310}
    with patch.object(team, "fetch_objects"), \
         patch.object(queue, "queue_entries", return_value=[]), \
         patch.object(queue, "members", return_value=copy.deepcopy(MEMBERS_11310)), \
         patch.object(queue, "authorize"), \
         patch.object(queue, "current_validations") as validations, \
         patch.dict(os.environ, {"GITHUB_SHA": "1e57066a7de6f64e272b64d1e43c7ebe24346a2c"}):
        state = team.authorize_queue(read, run, {})
    validations.assert_called_once()
    return state


def test_merge_permission_accepts_predecessor_landing_on_the_group_chain():
    for after in (DEV_211, LANDED[11312]["combined"]):
        state = authorize_real_queue(after)
        # The decision stays the exact authorized base and members; the
        # consumer settles to the landed prefix by combined commit.
        assert state["base"] == DEV_211 and state["head"] == GROUP_11310
        assert [m["number"] for m in state["members"]] == [11312, 11310]


@pytest.mark.parametrize("after,queue_after", [
    (GROUP_11310, GROUP_11310),          # the group head itself never lands mid-check
    ("8" * 40, GROUP_11310),             # off-chain destination motion
    (LANDED[11307]["combined"], GROUP_11310),  # backwards motion
    (DEV_211, "9" * 40),                 # queue ref replaced
    (LANDED[11312]["combined"], "9" * 40),
])
def test_merge_permission_still_refuses_any_other_motion(after, queue_after):
    import github_team_authority as team

    with pytest.raises(team.Refused, match="advanced during authorization"):
        authorize_real_queue(after, queue_after)


def test_source_identity_accepts_descriptive_run_name_and_binds_workflow_path_and_event():
    import github_team_authority as team

    cases = [
        (".github/workflows/ci.yml", "ci.yml", "pull_request", "PR #11441 · dev · descriptive title", 101),
        (".github/workflows/queue-validation.yml", "queue-validation.yml", "merge_group", "Queue · gh-readonly-queue/dev/pr-11441", 202),
    ]
    for path, filename, event, run_name, workflow_id in cases:
        run_payload = {
            "id": 9001,
            "run_attempt": 1,
            "head_sha": HEAD1,
            "path": f"{path}@refs/heads/dev",
            "name": run_name,
            "event": event,
            "workflow_id": workflow_id,
            "run_started_at": "2026-12-20T08:00:00Z",
            "repository": {"full_name": REPO},
        }
        routes = {
            f"repos/{REPO}/actions/runs/9001": run_payload,
            f"repos/{REPO}/actions/workflows/{filename}": {"id": workflow_id, "path": path},
            f"repos/{REPO}/actions/workflows/{filename}/runs?head_sha={HEAD1}&per_page=100": {
                "total_count": 1,
                "workflow_runs": [run_payload],
            },
        }
        resolved = team.source_identity(routes.__getitem__, {"id": 9001, "run_attempt": 1, "head_sha": HEAD1})
        assert resolved["id"] == 9001 and resolved["name"] == run_name

    # Event/path mismatch must still refuse even with a valid repository and workflow ID.
    mismatched = {
        "id": 9002,
        "run_attempt": 1,
        "head_sha": HEAD1,
        "path": ".github/workflows/ci.yml",
        "name": "PR Validation",
        "event": "merge_group",
        "workflow_id": 101,
        "run_started_at": "2026-12-20T08:00:00Z",
        "repository": {"full_name": REPO},
    }
    with pytest.raises(team.Refused, match="Source workflow, repository, SHA or current attempt changed"):
        team.source_identity({f"repos/{REPO}/actions/runs/9002": mismatched}.__getitem__,
                             {"id": 9002, "run_attempt": 1, "head_sha": HEAD1})


def _pr_validation_fixture():
    member = {"number": 12111, "head": HEAD1}
    state = {"repository": REPO, "branch": "dev", "members": [member]}
    run = {
        "id": 52084824098,
        "path": ".github/workflows/ci.yml",
        "name": "PR Validation",
        "event": "pull_request",
        "head_sha": HEAD1,
        "status": "completed",
        "conclusion": "success",
        "created_at": "2026-12-27T08:59:17Z",
        "run_started_at": "2026-12-27T08:59:17Z",
        "updated_at": "2026-12-27T09:37:42Z",
        "run_attempt": 1,
        "pull_requests": [{"number": 12111, "head": {"sha": HEAD1}}],
    }
    return state, run


def test_current_validations_retries_transient_empty_head_sha_listing():
    state, run = _pr_validation_fixture()
    empty = {"total_count": 0, "workflow_runs": []}
    present = {"total_count": 1, "workflow_runs": [run]}
    replies = iter([empty, empty, present, empty, present])
    sleeps = []

    def read(path):
        if "/runs?" in path:
            return next(replies)
        if "/jobs?" in path:
            return {
                "total_count": 1,
                "jobs": [{"name": "CI Status Gate", "conclusion": "success"}],
            }
        return run

    result = queue.current_validations(state, read=read, sleep=sleeps.append)
    assert result == [{"number": 12111, "head": HEAD1, "run": 52084824098, "attempt": 1}]
    assert sleeps == [1, 2, 1]


def test_current_validations_fails_closed_after_persistent_empty_head_sha_listing():
    state, _ = _pr_validation_fixture()
    owner = queue._module("verify-queue-entry-reuses-pr-validation.py", "empty_retry_owner")
    calls = 0
    sleeps = []

    def read(path):
        nonlocal calls
        assert "/runs?" in path
        calls += 1
        return {"total_count": 0, "workflow_runs": []}

    with (
        patch.object(queue, "_module", return_value=owner),
        pytest.raises(
            owner.QueueEntryRejected,
            match=f"no PR Validation run exists for PR head {HEAD1}",
        ),
    ):
        queue.current_validations(state, read=read, sleep=sleeps.append)
    assert calls == 4
    assert sleeps == [1, 2, 4]
