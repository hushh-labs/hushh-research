# Dependency Security Hygiene SOP

## Know what is open

`./bin/hushh agents security` compares the lock files in the current checkout
with GitHub's published advisories. It lists shipped packages first and keeps
development tools apart. Locally it also counts the open GitHub dependency, code
and secret alerts this login may read. It always exits 0.

- `./bin/hushh agents pr-inbox` ends with the same result in one line, so an
  agent sees it before it claims work. That line can be 30 minutes old.
- Every pull request shows it as a notice inside Preflight Checks. It uses only
  public advisory data, starts no runner and never decides the gate.
- A new advisory added by a branch still blocks that branch. See
  [Preflight findings](#preflight-findings).

When a shipped package is listed, find its open issue. If there is none, open
one. If it has no owner, tell the main orchestrator in the same turn. A critical
advisory without a fix still needs a decision: replace the package, limit how it
is reached, or accept the risk for a stated time. "Not checked" means the lookup
failed. Never report it as clean.

## Push-time remediation

Verify `git config --get core.hooksPath` reports `.githooks` after repository
setup. Existing clones need the reviewed hook on their current branch and a
fresh `origin/dev`. An ordinary push to the canonical origin starts a
background check after the
local validation gates pass. It uses the developer's authenticated GitHub CLI,
requires Python 3.11+ and leaves the original worktree and its index alone.
The reviewed hook and scripts must match `origin/dev`. A file lock coalesces
overlapping pushes. The hook prints a start message or the reason it skipped
an eligible push. Check the receipt timestamp before relying on a result.
No hosted polling workflow is installed.

1. Check the current Dev SHA, all open alert pages and package-specific PR
   claims. Read each affected manifest once per check. Compare every resolved
   version against the advisory range, including nested npm packages.
2. Resolve compatible web npm and protocol uv fixes separately. Only an isolated
   companion checkout can receive changes. Disable install scripts and builds,
   check the lock and exports and reject unrelated changes. A version number
   alone cannot establish compatibility.
3. Sign off the focused change, claim a new remote branch only if absent,
   verify the PR identity and request protected auto-merge on the exact head.
   Verify actual queue admission and the landed tree separately. No Admin
   bypass. Pushes of companion branches do not start another worker.
4. Read the latest local status with
   `cat "$(git rev-parse --git-common-dir)/security/latest.json"`.
   For a fresh read-only report, run
   `python3 .agents/skills/dependency-security-hygiene/scripts/push_security.py`.
   Missing evidence, unsatisfied constraints, unsupported ecosystems, major
   upgrades and failed checks need review. Reconcile an existing branch or PR
   before retrying. Track breaking changes on Project 79. Follow the existing
   protected promotion process for UAT and Main. Never infer alert closure from
   a Dev branch change.

## Preflight findings

Check the [CI fail-fast contract](../../../../docs/operations/releases/ci.md)
before requesting a rerun. For an added advisory, inspect the affected manifest
and review the exact pin against its parent constraints. Check existing Dev
companions and the push receipt. An advisory newly introduced on a feature
branch needs correction on that branch even if Dev is clean. Route a major
upgrade for review. Refresh generated notices when dependency versions change.
Retry a missing or malformed API response after checking service availability.
Do not waive the gate or suppress a finding to unblock an unrelated build.

## 1. Trigger and Deduplication Contract

1. Every coding agent running `./bin/hushh agents pre-pr` executes `check_dependency_advisories.py` against the target branch (`dev`, `uat`, or `main`).
2. Advisory findings do not block unrelated feature PRs.
   - If `status == "clean"` or `status == "unavailable"`, proceed immediately with the active feature PR.
   - If an advisory is listed in `claimed_by_open_pr` or `already_patched_on_target`, do not open a second PR.

## 2. Companion Security PR Procedure (Non-Breaking Fixes)

When `non_breaking_companion_pr` is non-empty for the active target branch:

1. **UAT TestFlight Freeze Guard:** If targeting `uat` and `uat_signing_input_caution` is `true` (or an active `ship-ios-testflight.yml` preflight/ship run is in flight), land the companion PR on `main` and `dev` first and hold `uat` until TestFlight completes so UAT tip and signing-input parity never drift mid-release.
2. **Ephemeral Governed Worktree:**
   - Run `python3 .agents/skills/repo-operations/scripts/worktree_hygiene.py --check` first.
   - Create an isolated worktree at `~/.local/share/hushh-task-worktrees/sec-patch-<target>` from `origin/<target>` on branch `fix/security-advisories-<target>`.
   - Never fold lockfile bumps into an unrelated feature branch.
3. **Apply Minimum Patched Version Only:**
   - `npm`: update only the affected package to `>= first_patched_version` via `npm install <pkg>@<version> --package-lock-only` (or targeted install) without mass-upgrading unrelated packages.
   - `pip` / `uv`: update the constraint and run `uv lock --upgrade-package <pkg>`.
   - `go`: update `go.mod` and `go.sum` to `v<first_patched_version>` (verified against `sum.golang.org` or `go mod tidy`).
   - `github-actions` / `gradle` / `swift`: update the exact action or package pin to `first_patched_version`.
4. **Fast Local Smoke Gate:**
   - Run the smallest authoritative smoke check for that ecosystem (for example, targeted unit/build check or module verification).
   - If the smoke check fails despite a non-major version bump, discard the bump, remove the temporary worktree, and treat the advisory under Section 3 (Breaking Upgrade Path).
5. **Sign-Off, PR Creation, and Mandatory Teardown:**
   - Commit with `git commit -s -m "fix(security): patch non-breaking GitHub security advisories on <target>"`.
   - Push, open the companion PR against `<target>` with the full PR template completed, enable auto-merge (`gh pr merge --auto`), and permanently remove `~/.local/share/hushh-task-worktrees/sec-patch-<target>` (`git worktree remove` + `git worktree prune`).

## 3. Breaking Upgrade Path (Project 79 Tracking)

When `breaking_project_79_issue` is non-empty (major SemVer jump required or a non-major bump failed local smoke):

1. Never force an unreviewed major dependency upgrade automatically during routine PR pushes.
2. Search open issues first (`gh issue list --repo hushh-labs/hushh-research --state open --search "<package> security"`) so duplicate issues are never created.
3. If no open issue exists, create one structured tracking issue using the repository bug/task form detailing the package, manifest path, vulnerable range, breaking `first_patched_version`, and affected surface, and attach it to Project 79 (`Hussh Action Items`) via the `planning-board` skill.
