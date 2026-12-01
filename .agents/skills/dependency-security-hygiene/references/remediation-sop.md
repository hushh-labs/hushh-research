# Dependency Security Hygiene SOP

## 1. Trigger and Deduplication Contract

1. Every coding agent running `./bin/hushh agents pre-pr` executes `check_dependency_advisories.py` against the target branch (`dev`, `uat`, or `main`).
2. The check is sub-second and non-blocking to feature PR validation:
   - If `status == "clean"` or `status == "unavailable"`, proceed immediately with the active feature PR.
   - If an advisory is listed in `claimed_by_open_pr` or `already_patched_on_target`, do not open a second PR.

## 2. Companion Security PR Procedure (Non-Breaking Fixes)

When `non_breaking_companion_pr` is non-empty for the active target branch:

1. **UAT TestFlight Freeze Guard:** If targeting `uat` and `uat_signing_input_caution` is `true` (or an active `ship-ios-testflight.yml` preflight/ship run is in flight), land the companion PR on `main` and `dev` first and hold `uat` until TestFlight completes so UAT tip and signing-input parity never drift mid-release.
2. **Ephemeral Governed Worktree:**
   - Run `~/.local/bin/worktree-hygiene --check` first.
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
