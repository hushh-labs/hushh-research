# Dependency Security Hygiene Anti-Rationalization Rules

1. **Do not fold shared lockfile bumps into unrelated feature PRs.** Mixing `package-lock.json`, `uv.lock`, or `go.mod` updates into a feature branch inflates targeted PR validation into full-suite shards and causes merge-queue lockfile collisions. Always use a separate deduplicated companion PR.
2. **Do not re-enable noisy weekly bulk Dependabot version-bump PRs.** `.github/dependabot.yml` keeps `open-pull-requests-limit: 0` across all ecosystems so GitHub's dependency graph scans every manifest without opening unsigned 100-package PRs that stall on DCO and UI/governance gates.
3. **Do not trust default-branch alert counts blindly on `dev` or `uat`.** GitHub's push banner reflects `main`. Always compare `first_patched_version` against `<target_sha>:<manifest>` via `check_dependency_advisories.py` before opening a PR.
4. **Do not auto-apply major SemVer jumps.** Route major upgrades or smoke-failing minor upgrades to a single deduplicated issue on Project 79 (`Hussh Action Items`).
5. **Do not mutate `uat` during an active TestFlight release cut.** Verify no `ship-ios-testflight.yml` run is waiting on `origin/uat` tip parity and verify `scripts/ci/verify-uat-native-release-inputs.py` before opening any `uat` companion PR.
