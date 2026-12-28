#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh

"""PR Validation restores the large build caches; only main saves them.

GitHub scopes an Actions cache to the ref that saved it. A pull_request run
saves under refs/pull/<N>/merge, which no other pull request can restore, and
every pull request can restore main's entries. All entries share one 10GB
budget. PR-scoped saves of the Swift package clone (~4.5GB each) evicted the
npm cache until that cache was removed on 2026-09-27, and at 20:00Z on
2026-10-14 PR-scoped Next.js entries were 5.50GB of a 10.65GB budget.

So PR Validation restores the Next.js and Swift binary-download caches
and never saves them, and trusted Main-owned workflows save each. Both ways
this breaks are silent, so this test checks them:

* a PR lane saves again (``actions/cache@`` instead of
  ``actions/cache/restore@``), which brings the eviction back;
* a restore stops looking up what its saver writes (path, key, restore-keys,
  or a step or env value the key is built from), which makes every restore a
  miss.
"""

from __future__ import annotations

import re
from pathlib import Path
from typing import Callable

ROOT = Path(__file__).resolve().parents[2]
CI = ".github/workflows/ci.yml"
SMOKE = ".github/workflows/main-post-merge-smoke.yml"
SPM_SAVER = ".github/workflows/ios-swift-package-cache.yml"
SETUP_UV = "consent-protocol/.github/actions/setup-python-uv/action.yml"
SECRET_SCAN = "scripts/ci/secret-scan.sh"
TESTFLIGHT = ".github/workflows/ship-ios-testflight.yml"
APPSTORE = ".github/workflows/release-ios-appstore.yml"

# (cache path, the PR Validation job that restores it, the workflow that saves it)
CACHES = (
    ("hushh-webapp/.next/cache", "web-core-check", SMOKE),
    ("consent-protocol/.mypy_cache", "protocol-check", SMOKE),
    ("${{ runner.temp }}/spm-cache/artifacts", "ios-native-check", SPM_SAVER),
)
MAIN_ONLY = "github.ref == 'refs/heads/main'"
# The Xcode version in the Swift package key must be the Xcode that resolved.
XCODE_FROM_KEY = "xcode-version: ${{ env.XCODE_VERSION }}"

STEP_FIELD = re.compile(r"^(?:      - |        )(uses|id|if): (.*)$", re.M)
WITH_FIELD = re.compile(r"^          (path|key|lookup-only): (.*)$", re.M)
RESTORE_KEYS = re.compile(r"^          restore-keys: \|\n((?:            .*\n?)+)", re.M)


def _read(path: str) -> str:
    return (ROOT / path).read_text(encoding="utf-8")


def _job(workflow: str, job: str) -> str:
    start = workflow.index(f"\n  {job}:\n")
    following = re.search(r"\n  [\w-]+:\n", workflow[start + 1 :])
    return workflow[start : start + 1 + following.start()] if following else workflow[start:]


def _steps(block: str) -> list[dict[str, str]]:
    steps = []
    for chunk in re.split(r"\n(?=      - )", block)[1:]:
        step = {key: value.strip() for key, value in STEP_FIELD.findall(chunk)}
        step.update({key: value.strip() for key, value in WITH_FIELD.findall(chunk)})
        restore_keys = RESTORE_KEYS.search(chunk)
        step["restore-keys"] = restore_keys.group(1).strip() if restore_keys else ""
        step["text"] = "\n".join(
            line.rstrip()
            for line in chunk.splitlines()
            if line.strip() and not line.strip().startswith("#")
        )
        steps.append(step)
    return steps


def _env(workflow: str, block: str, name: str) -> set[str]:
    pattern = re.compile(rf"^\s+{re.escape(name)}: (.+?)\s*$", re.M)
    head = workflow.split("\njobs:\n", 1)[0]
    return set(pattern.findall(head)) | set(pattern.findall(block))


def cache_scope_errors(read: Callable[[str], str] = _read) -> list[str]:
    errors: list[str] = []
    ci = read(CI)
    ci_cache_steps = [step for step in _steps(ci) if step.get("uses", "").startswith("actions/cache")]
    # Restoring or saving the multi-GiB full Swift clone cache (~4.8 GB) evicts
    # npm, Next.js, uv, and Gradle caches across the repository's 10 GB budget.
    for workflow_path in (CI, SPM_SAVER, TESTFLIGHT, APPSTORE):
        for step in _steps(read(workflow_path)):
            if step.get("uses", "").startswith("actions/cache") and (
                step.get("path") == "${{ runner.temp }}/spm"
                or "${{ runner.temp }}/spm\n" in step.get("text", "")
            ):
                errors.append(f"{workflow_path}: full Swift clone cache must not be restored or saved")
    for cache_path, job, saver_path in CACHES:
        for step in ci_cache_steps:
            if step.get("path") == cache_path and not step["uses"].startswith("actions/cache/restore@"):
                errors.append(
                    f"{CI}: {cache_path} must use actions/cache/restore; a pull_request "
                    f"save is PR-scoped and only spends the shared 10GB budget"
                )

        block = _job(ci, job)
        restores = [step for step in _steps(block) if step.get("path") == cache_path]
        saver = read(saver_path)
        saver_steps = [step for step in _steps(saver) if step.get("path") == cache_path]
        lookups = [step for step in saver_steps if step.get("uses", "").startswith("actions/cache/restore@")]
        saves = [step for step in saver_steps if step.get("uses", "").startswith("actions/cache/save@")]
        if len(restores) != 1 or len(lookups) != 1 or len(saves) != 1:
            errors.append(
                f"{cache_path}: expected one restore in {CI} {job} and one lookup plus one save "
                f"in {saver_path}; found {len(restores)}, {len(lookups)}, {len(saves)}"
            )
            continue
        restore, lookup, save = restores[0], lookups[0], saves[0]

        for field in ("key", "restore-keys"):
            if restore.get(field, "") != lookup.get(field, ""):
                errors.append(f"{cache_path}: {field} differs between {CI} {job} and {saver_path}")
        if save.get("key") != f"${{{{ steps.{lookup.get('id')}.outputs.cache-primary-key }}}}":
            errors.append(f"{saver_path}: save {cache_path} under the key its lookup step resolved")
        saver_job_name = {
            "hushh-webapp/.next/cache": "smoke-gate",
            "consent-protocol/.mypy_cache": "smoke-gate",
            "${{ runner.temp }}/spm-cache/artifacts": "save",
        }[cache_path]
        saver_job = _job(saver, saver_job_name)
        job_if = re.search(r"^    if: (.*)$", saver_job, re.M)
        if MAIN_ONLY not in save.get("if", "") and not (job_if and MAIN_ONLY in job_if.group(1)):
            errors.append(f"{saver_path}: save {cache_path} only from main ({MAIN_ONLY})")

        key = restore.get("key", "")
        for step_id in re.findall(r"steps\.([\w-]+)\.outputs", key):
            ours = [step["text"] for step in _steps(block) if step.get("id") == step_id]
            theirs = [step["text"] for step in _steps(saver) if step.get("id") == step_id]
            if len(ours) != 1 or ours != theirs:
                errors.append(f"{cache_path}: step {step_id}, part of the key, differs between {CI} and {saver_path}")
        for name in re.findall(r"env\.([A-Z0-9_]+)", key):
            ours_env, theirs_env = _env(ci, block, name), _env(saver, saver, name)
            if len(ours_env) != 1 or ours_env != theirs_env:
                errors.append(
                    f"{cache_path}: {name}, part of the key, is {sorted(ours_env)} in {CI} {job} "
                    f"but {sorted(theirs_env)} in {saver_path}"
                )
            if name == "XCODE_VERSION" and not (XCODE_FROM_KEY in block and XCODE_FROM_KEY in saver):
                errors.append(f"{cache_path}: both jobs must select Xcode with `{XCODE_FROM_KEY}`")
    return errors


def test_build_caches_are_saved_on_main_and_only_restored_by_prs() -> None:
    errors = cache_scope_errors()
    assert errors == [], "\n".join(errors)

    saver = _read(SPM_SAVER)
    spm_job = _job(saver, "save")
    spm_condition = re.search(r"^    if: (.*)$", spm_job, re.M)
    assert spm_condition and "github.event_name == 'schedule'" in spm_condition.group(1)
    assert "github.event_name == 'workflow_dispatch'" in spm_condition.group(1)
    triggers = saver.split("\njobs:\n", 1)[0]
    assert "\n  pull_request:" not in triggers
    assert "warm-playwright" not in saver
    assert "ms-playwright" not in _read(CI)


def test_pull_requests_never_save_npm_or_gradle_caches() -> None:
    """setup-node and setup-java save under the PR's own ref, 393MB of npm a time.

    On 2026-12-28 npm ci took a median 22s with a restored cache (128 Linux
    jobs) plus about 5s to restore it, against 18-33s with none (11 jobs).
    """
    for path in (CI, SMOKE, SPM_SAVER):
        for step in _steps(_read(path)):
            if step.get("uses", "").startswith(("actions/setup-node@", "actions/setup-java@")):
                assert not re.search(r"^ +cache: ", step["text"], re.M), (path, step["text"])
            if step.get("uses", "").startswith("actions/setup-node@"):
                # v6 caches npm by itself unless this is false.
                assert "package-manager-cache: false" in step["text"], (path, step["text"])


def test_guard_rejects_a_pr_save_and_a_drifted_key() -> None:
    """Negative control: each mutation is a regression the guard must catch."""

    real = {path: _read(path) for path in (CI, SMOKE, SPM_SAVER, TESTFLIGHT, APPSTORE)}

    def errors_after(path: str, old: str, new: str) -> list[str]:
        assert real[path].count(old) == 1, f"mutation anchor is not unique in {path}: {old!r}"
        mutated = dict(real)
        mutated[path] = real[path].replace(old, new)
        return cache_scope_errors(mutated.__getitem__)

    spm_restore = "uses: actions/cache/restore@v5\n        with:\n          path: ${{ runner.temp }}/spm-cache/artifacts"
    errors = errors_after(CI, spm_restore, spm_restore.replace("cache/restore@", "cache@"))
    assert any("must use actions/cache/restore" in error for error in errors), errors

    old_cache = """
      - uses: actions/cache/restore@v5
        with:
          path: ${{ runner.temp }}/spm
          key: obsolete-clone-cache
"""
    mutated = dict(real)
    mutated[CI] += old_cache
    assert any("full Swift clone cache" in error for error in cache_scope_errors(mutated.__getitem__))

    errors = errors_after(SPM_SAVER, 'XCODE_VERSION: "27.2"', 'XCODE_VERSION: "27.3"')
    assert any("XCODE_VERSION, part of the key" in error for error in errors), errors

    errors = errors_after(SMOKE, "date -u +%Y%m%d", "date -u +%Y%W")
    assert any("step nextjs-cache-day, part of the key" in error for error in errors), errors

    mypy_restore = "uses: actions/cache/restore@v5\n        with:\n          path: consent-protocol/.mypy_cache"
    errors = errors_after(CI, mypy_restore, mypy_restore.replace("cache/restore@", "cache@"))
    assert any("must use actions/cache/restore" in error for error in errors), errors

    next_save = (
        "- name: Save Next.js build cache\n"
        f"        if: {MAIN_ONLY} && !inputs.production_restoration && steps.nextjs-cache.outputs.cache-hit != 'true'"
    )
    errors = errors_after(SMOKE, next_save, next_save.replace(f"{MAIN_ONLY} && ", ""))
    assert any("only from main" in error for error in errors), errors

    mypy_save = (
        "- name: Save mypy incremental cache\n"
        f"        if: {MAIN_ONLY} && !inputs.production_restoration && steps.mypy-cache.outputs.cache-hit != 'true'"
    )
    errors = errors_after(SMOKE, mypy_save, mypy_save.replace(f"{MAIN_ONLY} && ", ""))
    assert any("only from main" in error for error in errors), errors


def test_uv_cache_retains_wheels_and_saves_only_on_main() -> None:
    setup_uv = _read(SETUP_UV)
    assert "enable-cache: true" in setup_uv
    assert "prune-cache: false" in setup_uv, (
        "setup-uv must retain PyPI wheels instead of running `uv cache prune --ci`"
    )
    assert (
        "save-cache: ${{ github.ref == 'refs/heads/main' && github.event_name == 'push' }}"
        in setup_uv
    ), "setup-uv must save wheel caches only on trusted main pushes"
    assert 'cache-suffix: "full-wheels"' in setup_uv


def test_ci_checkouts_eliminate_unfiltered_full_clones() -> None:
    ci = _read(CI)
    for job_name in ("preflight-checks", "repo-governance"):
        job = _job(ci, job_name)
        assert "--unshallow" in job and "--filter=blob:none" in job, (
            f"{job_name} must use bounded shallow checkout + targeted unshallow blob:none fetch"
        )

    db_job = _job(ci, "protocol-database-check")
    assert "fetch-depth: ${{ (inputs.uat_candidate_sha || inputs.production_recovery_sha) && '0' || '1' }}" in db_job

    for job_name in (
        "preflight-checks",
        "web-core-check",
        "web-targeted-check",
        "web-full-suite-check",
        "protocol-check",
        "integration-check",
    ):
        job = _job(ci, job_name)
        assert "blob:none" in job, (
            f"{job_name} must enable blob:none partial-clone filtering on full-history checkouts"
        )

    secret_scan_sh = _read(SECRET_SCAN)
    assert "remote.origin.promisor" in secret_scan_sh
    assert "fetch --no-tags --quiet origin --stdin" in secret_scan_sh



def test_draft_fidelity_is_advisory_only() -> None:
    ci = _read(CI)
    preflight = _job(ci, "preflight-checks")
    authority_pos = preflight.index("name: Require every authority check")
    ui_pos = preflight.index("name: Require every UI contract step")
    fidelity_pos = preflight.index("name: Merge Fidelity Gate (advisory)")
    assert authority_pos < ui_pos < fidelity_pos, (
        "advisory merge-fidelity step must run strictly after required preflight verdicts"
    )
    advisory = preflight[fidelity_pos:]
    condition = re.search(r"^\s+if: (.*)$", advisory, re.M)
    assert condition, "advisory merge-fidelity step must retain its event/base guard"
    assert "github.event.pull_request.draft != true" in condition.group(1), (
        "draft PRs should not spend runner time on this non-required advisory"
    )
    assert "continue-on-error: true" in advisory, (
        "merge-fidelity must remain non-blocking advisory"
    )
    assert "merge-fidelity-gate" not in _job(ci, "ci-status"), (
        "merge-fidelity must remain outside the required aggregate"
    )


def main() -> int:
    tests = (
        test_build_caches_are_saved_on_main_and_only_restored_by_prs,
        test_guard_rejects_a_pr_save_and_a_drifted_key,
        test_uv_cache_retains_wheels_and_saves_only_on_main,
        test_ci_checkouts_eliminate_unfiltered_full_clones,
        test_draft_fidelity_is_advisory_only,
    )
    for test in tests:
        test()
        print(f"ok {test.__name__}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
