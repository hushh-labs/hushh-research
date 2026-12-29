#!/usr/bin/env bash
set -euo pipefail

REPO="${GITHUB_REPO:-hushh-labs/hushh-research}"
BRANCH="${GITHUB_BRANCH:-main}"
REPO_ROOT="$(git rev-parse --show-toplevel)"
POLICY_FILE="${GITHUB_CI_GOVERNANCE_FILE:-$REPO_ROOT/config/ci-governance.json}"
POLICY_KEY="${GITHUB_POLICY_KEY:-}"
REQUIRED_CHECKS="${GITHUB_REQUIRED_CHECKS:-${GITHUB_REQUIRED_CHECK:-}}"
MIN_APPROVALS="${GITHUB_MIN_APPROVALS:-}"
REQUIRE_STRICT="${GITHUB_REQUIRE_STRICT:-}"
REQUIRE_MERGE_QUEUE="${GITHUB_REQUIRE_MERGE_QUEUE:-}"
REQUIRE_CONVERSATION_RESOLUTION="${GITHUB_REQUIRE_CONVERSATION_RESOLUTION:-}"

if ! command -v gh >/dev/null 2>&1; then
  echo "❌ GitHub CLI (gh) is required to verify live branch protection."
  exit 1
fi

if ! gh auth status >/dev/null 2>&1; then
  echo "❌ GitHub CLI is not authenticated. Run 'gh auth login' first."
  exit 1
fi

ENCODED_BRANCH="$(BRANCH_TO_ENCODE="$BRANCH" python3 - <<'PY'
import os
import urllib.parse

print(urllib.parse.quote(os.environ["BRANCH_TO_ENCODE"], safe=""))
PY
)"

REPO_JSON="$(gh api "repos/${REPO}")"
PROTECTION_JSON="$(gh api "repos/${REPO}/branches/${ENCODED_BRANCH}/protection")"
RULESETS_JSON="$(gh api "repos/${REPO}/rules/branches/${ENCODED_BRANCH}" || echo '[]')"
RULESET_LIST_JSON="$(gh api "repos/${REPO}/rulesets?includes_parents=true" || echo '[]')"
export REPO_JSON PROTECTION_JSON RULESETS_JSON RULESET_LIST_JSON POLICY_FILE BRANCH POLICY_KEY

python3 - "$REQUIRED_CHECKS" "$MIN_APPROVALS" "$REQUIRE_STRICT" "$REQUIRE_MERGE_QUEUE" "$REQUIRE_CONVERSATION_RESOLUTION" "$REPO" "$BRANCH" "$POLICY_KEY" <<'PY'
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

# Pin native subprocesses to the PATH-resolved CLI, including Windows .cmd fixtures.
gh_executable = shutil.which("gh")
if not gh_executable:
    raise SystemExit("GitHub CLI (gh) is required to verify live branch protection")

required_checks_arg, expected_approvals_arg, require_strict_arg, require_merge_queue_arg, require_conversation_resolution_arg, repo, branch, policy_key_arg = sys.argv[1:]
policy = json.loads(Path(os.environ["POLICY_FILE"]).read_text(encoding="utf-8"))
if policy.get("authorization", {}).get("native_teams"):
    root = Path(subprocess.run(["git", "rev-parse", "--show-toplevel"], check=True, capture_output=True, text=True).stdout.strip())
    sys.path.insert(0, str(root / "scripts/ci"))
    from github_team_authority import local_policy
    policy = local_policy(policy)
branch_flow = policy.get("branch_flow") or {}
prepared = branch_flow.get("prepared_branches", {}).get(branch, {})
known_policy_key = (
    "main" if branch == branch_flow.get("promotion_branch", "main")
    else "pr_train" if branch == branch_flow.get("train_branch", "integration/pr-train")
    else prepared.get("policy_key")
)
if not known_policy_key or (policy_key_arg and policy_key_arg != known_policy_key):
    print(f"ERROR: branch '{branch}' has no matching authored protection policy")
    sys.exit(1)
policy_key = known_policy_key
if policy_key not in policy:
    print(f"ERROR: policy key '{policy_key}' is missing from {os.environ['POLICY_FILE']}")
    sys.exit(1)
branch_policy = dict(policy[policy_key])
native_prepared = bool(prepared.get("owner_admin_ruleset_name"))
if native_prepared:
    root = Path(subprocess.run(["git", "rev-parse", "--show-toplevel"],
                              check=True, capture_output=True, text=True).stdout.strip())
    sys.path.insert(0, str(root / "scripts/ci"))
    from prepared_branch_governance import branch_policy as prepared_policy
    branch_policy = prepared_policy(policy, branch)
if prepared:
    branch_policy["merge_queue_ruleset_name"] = prepared["merge_queue_ruleset_name"]
repository_policy = policy.get("repository") or {}
required_checks = [
    item.strip()
    for item in (required_checks_arg or branch_policy["required_status_check"]).split(",")
    if item.strip()
]
expected_approvals = int(expected_approvals_arg or branch_policy["required_approving_reviews"])
require_strict = (
    require_strict_arg.lower() == "true"
    if require_strict_arg
    else bool(branch_policy.get("require_strict_status_checks", False))
)
require_merge_queue = (
    require_merge_queue_arg.lower() == "true"
    if require_merge_queue_arg
    else bool(branch_policy["merge_queue_required"])
)
require_last_push_approval = bool(branch_policy.get("require_last_push_approval", False))
require_conversation_resolution = (
    require_conversation_resolution_arg.lower() == "true"
    if require_conversation_resolution_arg
    else bool(branch_policy.get("require_conversation_resolution", False))
)
expected_bypass = sorted(branch_policy["review_bypass_users"])
expected_bypass_team_slug = str(branch_policy.get("review_bypass_team_slug") or "").strip()
expected_queue_bypass = sorted(branch_policy["merge_queue_bypass_users"])
expected_queue_bypass_team_name = str(branch_policy.get("merge_queue_bypass_team_name") or "").strip()
expected_queue_bypass_team_slug = str(branch_policy.get("merge_queue_bypass_team_slug") or "").strip()
expected_queue_ruleset_name = str(branch_policy.get("merge_queue_ruleset_name") or "").strip()
expected_allow_auto_merge = repository_policy.get("allow_auto_merge")
native_team_authority = bool(policy.get("authorization", {}).get("native_teams"))
if native_team_authority:
    expected_bypass = []
    if branch == "main" or native_prepared:
        expected_bypass_team_slug = "pipeline-editors"
        expected_queue_bypass_team_slug = "pipeline-editors"
        expected_queue_bypass_team_name = "pipeline-editors"
repo_data = json.loads(os.environ["REPO_JSON"])
data = json.loads(os.environ["PROTECTION_JSON"])
rulesets = json.loads(os.environ["RULESETS_JSON"])
ruleset_list = json.loads(os.environ["RULESET_LIST_JSON"])

# Review exceptions apply only to the explicitly mapped branch, never to a
# downstream lane that happens to share a policy key.
if branch_flow.get("review_rulesets", {}).get(branch):
    if branch != "main" or data.get("required_pull_request_reviews") is not None:
        raise SystemExit("Mapped Main review authority requires retirement of duplicate classic reviews")
    import importlib.util
    root = Path(subprocess.run(["git", "rev-parse", "--show-toplevel"],
                              check=True, capture_output=True, text=True).stdout.strip())
    spec = importlib.util.spec_from_file_location("apply_governance", root / "scripts/ci/apply-governance.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    def read_review(args):
        return json.loads(subprocess.run([gh_executable, *args], check=True,
                                        capture_output=True, text=True).stdout)
    reviewed = module.verify_main_review_ruleset(policy, read=read_review, repo=repo)
    if branch_policy.get("owner_admin_ruleset_name") and branch_policy.get("merge_queue_bypass_users"):
        module.reconcile_owner_admin_ruleset(policy, verify_only=True, read=read_review, repo=repo)
    params = reviewed["rules"][0]["parameters"]
    # Feed the same policy comparison below from the verified effective boundary.
    data["required_pull_request_reviews"] = {
        "required_approving_review_count": params["required_approving_review_count"],
        "require_last_push_approval": params["require_last_push_approval"],
        "require_code_owner_reviews": params["require_code_owner_review"],
        "bypass_pull_request_allowances": {
            "users": [{"login": login} for login in expected_bypass], "teams": [{"slug": "pipeline-editors"}] if native_team_authority else [], "apps": [],
        },
    }

if native_prepared:
    import importlib.util
    spec = importlib.util.spec_from_file_location("apply_governance", root / "scripts/ci/apply-governance.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    def read_prepared(args):
        return json.loads(subprocess.run([gh_executable, *args], check=True,
                                        capture_output=True, text=True).stdout)
    module.reconcile_protected_pipeline_review(policy, verify_only=True, read=read_prepared)
    module.reconcile_owner_admin_ruleset(policy, branch=branch, verify_only=True, read=read_prepared, repo=repo)
    if branch == "uat-isolated":
        from prepared_branch_governance import _same_protection, protection_payload
        if not _same_protection(data, protection_payload(branch_policy)):
            raise SystemExit("Isolated classic protection differs from the exact authored policy")
    # Source equality gates Stage B activation in the mutation owner. Requiring
    # it here would prevent the verified source-sync PR from landing.
    expected_owner_actors = ([module.pipeline_team_actor(read_prepared), *module.org_admin_actors(policy, branch)] if native_team_authority else [
        {"actor_id": read_prepared(["api", f"users/{login}"])["id"], "actor_type": "User", "bypass_mode": "pull_request"}
        for login in sorted(branch_policy["merge_queue_bypass_users"])
    ])

checks = []
checks.extend((data.get("required_status_checks") or {}).get("contexts", []))
checks.extend(
    check.get("context")
    for check in (data.get("required_status_checks") or {}).get("checks", [])
    if check.get("context")
)
if (branch == "main" or native_prepared) and policy.get("authorization", {}).get("org_admin_emergency_bypass"):
    # The exact owner rule verified above now holds this check, and only
    # organization admins may pass it through a PR. A leftover classic copy
    # would silently disable that emergency route.
    if checks:
        raise SystemExit("Classic protection still repeats the CI check; the emergency override is not active")
    checks = [
        check.get("context")
        for item in rulesets if item.get("type") == "required_status_checks"
        for check in item.get("parameters", {}).get("required_status_checks", [])
    ]
checks = sorted(set(checks))
strict_checks = (data.get("required_status_checks") or {}).get("strict", False)

approvals = (
    data.get("required_pull_request_reviews", {}).get("required_approving_review_count", 0)
)
last_push_approval = (
    data.get("required_pull_request_reviews", {}).get("require_last_push_approval", False)
)
force_pushes = data.get("allow_force_pushes", {}).get("enabled", False)
deletions = data.get("allow_deletions", {}).get("enabled", False)
admins_enforced = data.get("enforce_admins", {}).get("enabled", False)
conversation_resolution = data.get("required_conversation_resolution", {}).get("enabled", False)
allow_auto_merge = bool(repo_data.get("allow_auto_merge", False))
merge_queue_enabled = any(
    item.get("type") == "merge_queue" and item.get("parameters")
    for item in rulesets
)
bypass_users = sorted(
    user.get("login", "").strip()
    for user in (
        data.get("required_pull_request_reviews", {})
        .get("bypass_pull_request_allowances", {})
        .get("users", [])
    )
    if user.get("login")
)
bypass_team_slugs = sorted(
    team.get("slug", "").strip()
    for team in (
        data.get("required_pull_request_reviews", {})
        .get("bypass_pull_request_allowances", {})
        .get("teams", [])
    )
    if team.get("slug")
)

merge_queue_bypass = []
merge_queue_bypass_team_names = []
merge_queue_bypass_team_slugs = []
expected_queue_team_members = set()
prepared_queue_matches = 0
for ruleset in ruleset_list:
    if ruleset.get("target") != "branch" or ruleset.get("enforcement") != "active":
        continue
    ruleset_id = ruleset.get("id")
    if not ruleset_id:
        continue
    detail = json.loads(
        subprocess.run(
            [gh_executable, "api", f"repos/{repo}/rulesets/{ruleset_id}"],
            check=True,
            capture_output=True,
            text=True,
        ).stdout
    )
    if expected_queue_ruleset_name and detail.get("name") != expected_queue_ruleset_name:
        continue
    if branch == "main" and branch_policy.get("owner_admin_ruleset_name"):
        # Do not normalize away unknown actor types or unresolved account IDs.
        if (detail.get("conditions") != {"ref_name": {"include": ["refs/heads/main"], "exclude": []}}
                or module.actor_keys(detail.get("bypass_actors", [])) != module.actor_keys(reviewed["bypass_actors"])):
            raise SystemExit("Main owner queue exception contains unknown actors, modes or scope")
    if native_prepared and module.actor_keys(detail.get("bypass_actors", [])) != module.actor_keys(expected_owner_actors):
        raise SystemExit("Prepared queue exception contains unknown actors, modes or scope")
    if prepared:
        # Prepared queues are deliberately exact-ref rules, not wildcard inference.
        refs = detail.get("conditions", {}).get("ref_name", {})
        if not (
            detail.get("target") == "branch"
            and detail.get("enforcement") == "active"
            and refs.get("include") == [f"refs/heads/{branch}"]
            and refs.get("exclude") == []
            and any(rule.get("type") == "merge_queue" and rule.get("parameters")
                    for rule in detail.get("rules", []))
        ):
            continue
        prepared_queue_matches += 1
    if not expected_queue_bypass and detail.get("bypass_actors"):
        raise SystemExit("Merge queue policy forbids every bypass actor, including unresolved roles and apps")
    for actor in detail.get("bypass_actors") or []:
        actor_name = ""
        actor_type = str(actor.get("actor_type") or "").strip()
        if actor_type == "Team":
            actor_id = actor.get("actor_id")
            if actor_id:
                team_detail = json.loads(
                    subprocess.run(
                        [gh_executable, "api", f"organizations/140115870/team/{actor_id}"],
                        check=True,
                        capture_output=True,
                        text=True,
                    ).stdout
                )
                team_slug = str(team_detail.get("slug") or "").strip()
                team_name = str(team_detail.get("name") or "").strip()
                if team_slug:
                    merge_queue_bypass_team_slugs.append(team_slug)
                if team_name:
                    merge_queue_bypass_team_names.append(team_name)
                if team_slug:
                    memberships = json.loads(
                        subprocess.run(
                            [gh_executable, "api", "--paginate", "--slurp", f"organizations/140115870/team/{actor_id}/members"],
                            check=True,
                            capture_output=True,
                            text=True,
                        ).stdout
                    )
                    for page in memberships:
                        if not isinstance(page, list):
                            raise ValueError("Invalid paginated team membership response")
                        for member in page:
                            member_login = str(member.get("login") or "").strip()
                            if not member_login:
                                raise ValueError("Team member has no login")
                            merge_queue_bypass.append(member_login)
                            if team_slug == expected_queue_bypass_team_slug:
                                expected_queue_team_members.add(member_login)
        else:
            actor_info = actor.get("actor") or {}
            if isinstance(actor_info, dict):
                actor_name = str(actor_info.get("login") or actor_info.get("name") or "").strip()
            # Repository ruleset responses identify direct user actors by their
            # numeric account ID without embedding a login. Resolve only against
            # the policy's bounded allowlist so the verifier can compare the
            # live actor rather than silently dropping it.
            actor_id = actor.get("actor_id")
            if not actor_name and actor_id:
                for expected_login in expected_queue_bypass:
                    user_detail = json.loads(
                        subprocess.run(
                            [gh_executable, "api", f"users/{expected_login}"],
                            check=True,
                            capture_output=True,
                            text=True,
                        ).stdout
                    )
                    if user_detail.get("id") == actor_id:
                        actor_name = expected_login
                        break
            if actor_name:
                merge_queue_bypass.append(actor_name)
merge_queue_bypass = sorted(set(merge_queue_bypass))
merge_queue_bypass_team_names = sorted(set(merge_queue_bypass_team_names))
merge_queue_bypass_team_slugs = sorted(set(merge_queue_bypass_team_slugs))

errors = []
if prepared and prepared_queue_matches != 1:
    errors.append("prepared branch requires exactly one active, exact-ref named merge queue ruleset")
pending_queue_bypass = []
missing_queue_bypass = sorted(set(expected_queue_bypass) - set(merge_queue_bypass))
if missing_queue_bypass and expected_queue_bypass_team_slug in merge_queue_bypass_team_slugs:
    # An approved invitation is not active authority. Only an already-active
    # governed operator may classify somebody else's confirmed pending/member
    # state as advisory. Missing, inaccessible or inconsistent membership still
    # fails, as do every extra actor and all other protection checks below.
    actor = json.loads(subprocess.run(
        [gh_executable, "api", "user"], check=True, capture_output=True, text=True,
    ).stdout).get("login")
    if actor not in expected_queue_bypass or actor not in expected_queue_team_members:
        errors.append("authenticated operator is not an active governed queue-team member")
    else:
        organization = repo.split("/", 1)[0]
        for login in missing_queue_bypass:
            result = subprocess.run(
                [gh_executable, "api", f"orgs/{organization}/teams/{expected_queue_bypass_team_slug}/memberships/{login}"],
                capture_output=True, text=True,
            )
            if result.returncode != 0:
                continue
            try:
                membership = json.loads(result.stdout)
            except (ValueError, TypeError):
                continue
            if isinstance(membership, dict) and membership.get("state") == "pending" and membership.get("role") == "member":
                pending_queue_bypass.append(login)
if expected_allow_auto_merge is not None and allow_auto_merge != bool(expected_allow_auto_merge):
    errors.append(
        f"repository allow_auto_merge drifted: expected {bool(expected_allow_auto_merge)}, got {allow_auto_merge}"
    )
for required_check in required_checks:
    if required_check not in checks:
        errors.append(f"required status check missing: {required_check}")
if approvals != expected_approvals:
    errors.append(f"required approvals drifted: expected {expected_approvals}, got {approvals}")
if bool(branch_policy.get("require_code_owner_reviews")) != bool(data.get("required_pull_request_reviews", {}).get("require_code_owner_reviews")):
    errors.append("code-owner approval policy differs from authored authority")
if require_last_push_approval != bool(last_push_approval):
    errors.append("latest-push approval policy differs from authored authority")
if strict_checks != require_strict:
    errors.append(f"strict branch-age policy drifted: expected {require_strict}, got {strict_checks}")
if require_conversation_resolution and not conversation_resolution:
    errors.append("required conversation resolution is not enabled")
if not admins_enforced:
    errors.append("administrators can bypass required branch checks/review")
if branch == "main" and branch_policy.get("merge_users"):
    restrictions = data.get("restrictions") or {}
    actual_users = sorted(row["login"] for row in restrictions.get("users", []))
    restrict_writers = branch_policy.get("restrict_writes_to_merge_users", True)
    if type(restrict_writers) is not bool:
        errors.append("Main writer policy is malformed")
    elif not restrict_writers:
        if data.get("restrictions") is not None:
            errors.append("Main's human writer filter still blocks the authorized native queue")
        if not require_merge_queue:
            errors.append("Main requester authorization requires the native merge queue")
    elif actual_users != sorted(branch_policy["merge_users"]) or restrictions.get("teams") or restrictions.get("apps"):
        errors.append("Main actual-merger restrictions differ from the approved operators")
if force_pushes:
    errors.append("force pushes are allowed")
if deletions:
    errors.append("branch deletions are allowed")
if require_merge_queue and not merge_queue_enabled:
    errors.append("merge queue rule is not enabled on the branch")
if bypass_users != expected_bypass:
    errors.append(f"review bypass users drifted: expected {expected_bypass}, got {bypass_users}")
if bypass_team_slugs != ([expected_bypass_team_slug] if expected_bypass_team_slug else []):
    errors.append(
        f"review bypass team drifted: expected {[expected_bypass_team_slug]}, got {bypass_team_slugs}"
    )
if sorted(set(merge_queue_bypass) | set(pending_queue_bypass)) != expected_queue_bypass:
    errors.append(
        f"merge queue bypass actors drifted: expected {expected_queue_bypass}, got {merge_queue_bypass}"
    )
if not expected_queue_bypass_team_slug and merge_queue_bypass_team_slugs:
    errors.append("Unexpected queue bypass team survives the required combined-result boundary")
if expected_queue_bypass_team_slug and merge_queue_bypass_team_slugs != [expected_queue_bypass_team_slug]:
    errors.append(
        f"merge queue bypass team drifted: expected {[expected_queue_bypass_team_slug]}, got {merge_queue_bypass_team_slugs}"
    )
if expected_queue_bypass_team_name and merge_queue_bypass_team_names != [expected_queue_bypass_team_name]:
    errors.append(
        f"merge queue bypass team name drifted: expected {[expected_queue_bypass_team_name]}, got {merge_queue_bypass_team_names}"
    )

print(f"Branch protection summary ({branch}): allow_auto_merge={allow_auto_merge}, "
      f"checks={checks}, approvals={approvals}, "
      f"latest_push_approval={last_push_approval}, strict={strict_checks}, "
      f"enforce_admins={admins_enforced}, allow_force_pushes={force_pushes}, "
      f"allow_deletions={deletions}, conversation_resolution={conversation_resolution}, "
      f"merge_queue_enabled={merge_queue_enabled}, "
      f"review_bypass_users={bypass_users}, review_bypass_team_slugs={bypass_team_slugs}, "
      f"merge_queue_bypass={merge_queue_bypass}, "
      f"merge_queue_bypass_team_names={merge_queue_bypass_team_names}, "
      f"merge_queue_bypass_team_slugs={merge_queue_bypass_team_slugs}")

if pending_queue_bypass:
    print(f"ADVISORY: approved queue-team invitations await activation: {pending_queue_bypass}; "
          "these users have no active team authority")

if errors:
    for error in errors:
        print(f"ERROR: {error}")
    sys.exit(1)
PY

python3 - <<'PY'
import json
import os
import sys

data = json.loads(os.environ["RULESETS_JSON"])
if not data:
    print("Rulesets: none attached to this branch.")
else:
    names = [f"{item.get('name', '<unnamed>')} ({item.get('type', 'unknown')})" for item in data]
    print(f"Rulesets: {names}")
PY

echo "✅ Live branch protection for '${BRANCH}' matches the documented minimum contract."
