"""CI path-filter contracts: lane closure and exact auth-health focus."""

from __future__ import annotations

import ast
import json
import os
import re
import subprocess
import sys
from functools import cache
from pathlib import Path

import pathspec
import pytest
import yaml

ROOT = Path(__file__).resolve().parents[2]
WORKFLOW_PATH = ROOT / ".github" / "workflows" / "ci.yml"
ORCHESTRATOR = "scripts/ci/orchestrate.sh"
SCRIPTS_CI = "scripts/ci/"
AUTH_HEALTH_SOURCE = "deploy/observability/auth_health_job.py"
AUTH_HEALTH_TESTS = (
    "consent-protocol/tests/test_auth_health_deployment.py",
    "consent-protocol/tests/test_auth_health_inventory.py",
    "consent-protocol/tests/test_auth_health_lease_rest.py",
    "consent-protocol/tests/test_auth_health_uat_activation.py",
    "consent-protocol/tests/test_auth_health_uat_installation.py",
    "consent-protocol/tests/test_auth_health_wif_scopes.py",
    "consent-protocol/tests/test_phone_list_health.py",
)
AUTH_HEALTH_PATHS = frozenset(
    (
        AUTH_HEALTH_SOURCE,
        "deploy/observability/auth_health_inventory.py",
        "deploy/observability/setup_auth_health.py",
        "deploy/observability/auth_health_uat_common.py",
        "deploy/observability/auth_health_uat_job_install.py",
        "deploy/observability/auth_health_uat_timer_activation.py",
        "deploy/observability/auth_health_uat_installer.py",
        "consent-protocol/tests/auth_health_uat_cloud_fakes.py",
        "consent-protocol/tests/auth_health_uat_installer_fixtures.py",
        *AUTH_HEALTH_TESTS,
    )
)
WORKFLOW_EXPRESSION_RE = re.compile(r"\$\{\{\s*(.*?)\s*\}\}")

LANE_OUTPUT_RE = re.compile(r"outputs\.(frontend|backend|document)\s*==\s*'true'")
STAGE_ARM_RE = re.compile(r"^    ([\w|-]+)\)\n(.*?)^      ;;", re.MULTILINE | re.DOTALL)
ORCHESTRATE_RE = re.compile(r"orchestrate\.sh\s+([\w-]+)")
# The jobs this guard must find; if the `if:` shape changes and discovery
# returns nothing, the guard would pass vacuously.
EXPECTED_JOBS = {
    "web-core-check": {"frontend"},
    "web-targeted-check": {"frontend"},
    "web-full-suite-check": {"frontend"},
    "protocol-check": {"backend"},
    "protocol-check-two": {"backend"},
    "protocol-check-three": {"backend"},
    "protocol-database-check": {"backend"},
    "protocol-database-check-two": {"backend"},
    "protocol-database-check-three": {"backend"},
    "protocol-database-check-four": {"backend"},
    "protocol-database-check-five": {"backend"},
    "protocol-database-check-six": {"backend"},
    "protocol-database-check-seven": {"backend"},
    "protocol-database-check-eight": {"backend"},
    "mcp-package-check": {"backend"},
    "integration-check": {"frontend", "backend", "document"},
}

# Actual shared runtime/image inputs used by the governed environment releases.
# Application flags, policy and SQL already fall under consent-protocol/**.
# Workflow-only changes use the focused controller owner below.
DELETION_RELEASE_WORKFLOWS = (
    ".github/workflows/deploy-dev-implementation.yml",
    ".github/workflows/deploy-uat-implementation.yml",
    ".github/workflows/deploy-dev.yml",
    ".github/workflows/deploy-uat.yml",
    ".github/workflows/deploy-production.yml",
)
DELETION_RELEASE_INPUTS = (
    "deploy/drive/rollback_after_worker_failure.sh",
    "deploy/backend.cloudbuild.yaml",
    "deploy/backend-image.cloudbuild.yaml",
    "deploy/frontend.cloudbuild.yaml",
    "deploy/frontend-image.cloudbuild.yaml",
    "deploy/dev.autodeploy.backend.cloudbuild.yaml",
    "scripts/ops/sync_backend_runtime_secrets.py",
    "scripts/ops/runtime_config_retention.py",
    "scripts/ops/scope_commerce_runtime_policy.py",
    "scripts/ops/shared_files_runtime_policy.py",
    "scripts/ops/passkey_domain_policy.py",
    "scripts/ops/upsert_gcp_secret.py",
    "scripts/ops/sync_frontend_runtime_secrets.py",
    "config/runtime-capacity.json",
)
RESTORATION_FIXTURE_INPUTS = (
    "consent-protocol/tests/helpers/production_release_tools.py",
    "consent-protocol/tests/test_production_restoration_operation.py",
)
RESTORATION_FIXTURE_OWNER_TESTS = (
    "consent-protocol/tests/test_production_restoration_operation.py",
    "consent-protocol/tests/test_phone_schema_origin.py",
    "consent-protocol/tests/test_phone_schema_history_compatibility.py",
    "consent-protocol/tests/test_phone_schema_job_history.py",
    "consent-protocol/tests/test_phone_schema_qualification.py",
)


class _Filter:
    def __init__(self, patterns: list[str]) -> None:
        # paths-filter expands brace alternatives; pathspec does not. Retain
        # those alternatives when checking real runtime paths in this fixture.
        expanded = [item for pattern in patterns for item in self._expand(pattern)]
        self.includes = [p for p in expanded if not p.startswith("!")]
        self.excludes = [p[1:] for p in expanded if p.startswith("!")]
        self._include = pathspec.PathSpec.from_lines("gitignore", self.includes)
        self._exclude = pathspec.PathSpec.from_lines("gitignore", self.excludes)

    @classmethod
    def _expand(cls, pattern: str) -> list[str]:
        match = re.search(r"\{([^{}]+)\}", pattern)
        if not match:
            return [pattern]
        return [
            expanded
            for alternative in match.group(1).split(",")
            for expanded in cls._expand(
                pattern[: match.start()] + alternative + pattern[match.end() :]
            )
        ]

    def match_file(self, path: str) -> bool:
        return self._include.match_file(path) and not self._exclude.match_file(path)


@cache
def _workflow() -> dict:
    return yaml.safe_load(WORKFLOW_PATH.read_text(encoding="utf-8"))


def _paths_filter_step() -> dict:
    for step in _workflow()["jobs"]["preflight-checks"]["steps"]:
        if str(step.get("uses") or "").startswith("dorny/paths-filter"):
            return step
    raise AssertionError("The preflight-checks job no longer uses dorny/paths-filter")


def _filter_patterns() -> dict[str, list[str]]:
    filters = yaml.safe_load(_paths_filter_step()["with"]["filters"])
    return {name: [str(p) for p in patterns] for name, patterns in filters.items()}


def _filters(patterns: dict[str, list[str]] | None = None) -> dict[str, _Filter]:
    source = _filter_patterns() if patterns is None else patterns
    return {name: _Filter(list(lines)) for name, lines in source.items()}


def test_dependency_review_filter_is_scoped_and_wired_to_preflight():
    jobs = _workflow()["jobs"]
    assert (
        jobs["preflight-checks"]["outputs"]["dependencies"]
        == "${{ steps.filter.outputs.dependencies }}"
    )
    selected = _filters()["dependencies"].match_file
    for path in (
        "hushh-webapp/package-lock.json",
        "packages/hushh-mcp/package.json",
        "hushh-webapp/e2e/fixtures/direct-calls-relay/go.mod",
        "hushh-webapp/e2e/fixtures/direct-calls-relay/go.sum",
        "consent-protocol/requirements-dev.txt",
        "consent-protocol/uv.lock",
        "consent-protocol/pyproject.toml",
        "hushh-webapp/ios/App/Package.resolved",
        "hushh-webapp/android/app/build.gradle",
        ".github/workflows/ci.yml",
        "consent-protocol/.github/actions/setup-python-uv/action.yml",
    ):
        assert selected(path), path
    for path in ("docs/guide.md", "hushh-webapp/app/page.tsx", "consent-protocol/app.py"):
        assert not selected(path), path


def _resolve_path_outputs(
    event: str,
    filter_outputs: dict[str, str],
    tmp_path: Path,
    *,
    override: bool,
    level="focused",
    target="main",
    owner_route="false",
) -> dict[str, str]:
    """Run the workflow's real resolver with bounded synthetic filter outputs."""
    step = next(
        item
        for item in _workflow()["jobs"]["preflight-checks"]["steps"]
        if item.get("id") == "resolve"
    )
    override_outputs = {
        "frontend": "true",
        "backend": "true",
        "ios": "true",
        "android": "true",
        "editor": "true",
    }
    values = {
        "steps.override.outcome": "success" if override else "skipped",
        **{f"steps.override.outputs.{name}": value for name, value in override_outputs.items()},
        **{f"steps.filter.outputs.{name}": value for name, value in filter_outputs.items()},
    }

    def replace_expression(match: re.Match[str]) -> str:
        expression = match.group(1)
        assert expression in values, f"unmodelled path resolver input: {expression}"
        return values[expression]

    script = WORKFLOW_EXPRESSION_RE.sub(replace_expression, step["run"])
    output = tmp_path / "path-outputs"
    env = {
        "GITHUB_OUTPUT": str(output),
        "EVENT_NAME": event,
        "CI_VALIDATION_LEVEL": level,
        "AUTH_HEALTH_FILTER": filter_outputs.get("auth_health", ""),
        "NON_AUTH_HEALTH_FILTER": filter_outputs.get("non_auth_health", ""),
        "TARGET_REF": target,
        "IOS_FILTER": filter_outputs.get("ios", ""),
        "IOS_NATIVE_FILTER": filter_outputs.get("ios_native", ""),
        "INTEGRATION_FILTER": filter_outputs.get("integration_input", ""),
        "MCP_FILTER": filter_outputs.get("mcp_input", ""),
        "OWNER_ROUTE": owner_route,
        **{key: value for key, value in filter_outputs.items() if key.isupper()},
    }
    completed = subprocess.run(  # noqa: S603 - executes the workflow's real resolver
        ["bash", "--noprofile", "--norc", "-eo", "pipefail", "-c", script],  # noqa: S607
        cwd=ROOT,
        env={**os.environ, **env},
        capture_output=True,
        text=True,
        check=False,
    )
    assert completed.returncode == 0, completed.stderr
    return dict(line.split("=", 1) for line in output.read_text().splitlines())


def _core_outputs(
    event: str, target: str, tmp_path: Path, owner_route: str = "false", **filters: str
) -> dict[str, str]:
    names = ("frontend", "backend", "document", "ios", "android", "editor")
    values = {**dict.fromkeys(names, "true"), **filters}
    outputs = _resolve_path_outputs(
        event, values, tmp_path, override=False, target=target, owner_route=owner_route
    )
    return {name: outputs[name] for name in ("ios", "integration_lane", "mcp_lane")}


@pytest.mark.parametrize(
    "target,lower,upper,expected",
    [
        ("dev", "consent-protocol/api/a.py", "hushh-webapp/components/b.tsx", ("true", "true")),
        ("dev", "hushh-webapp/components/a.tsx", "consent-protocol/api/b.py", ("true", "true")),
        ("uat", "hushh-webapp/components/a.tsx", "consent-protocol/api/b.py", ("true", "true")),
        (
            "main",
            "hushh-webapp/components/a.tsx",
            "hushh-webapp/components/b.tsx",
            ("true", "false"),
        ),
        ("landed", "consent-protocol/api/a.py", "hushh-webapp/components/b.tsx", None),
        ("missing", "consent-protocol/api/a.py", "hushh-webapp/components/b.tsx", None),
    ],
)
def test_merge_group_filters_cover_the_target_stack(
    target, lower, upper, expected, tmp_path, monkeypatch
):
    monkeypatch.syspath_prepend(str(ROOT / "scripts/ci"))
    from gha_workflow import evaluate

    env = {"HOME": str(tmp_path), "PATH": os.environ["PATH"], "GIT_CONFIG_NOSYSTEM": "1"}

    def git(*args):
        return subprocess.check_output(  # noqa: S603
            ["git", "-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", *args],
            cwd=tmp_path,
            env=env,
            text=True,
        ).strip()

    git("init", "-q")
    git("commit", "--allow-empty", "-qm", "base")
    if target != "missing":
        git("update-ref", f"refs/remotes/origin/{target}", "HEAD")
    for path in (lower, upper):
        (tmp_path / path).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / path).write_text("change")
        git("add", path)
        git("commit", "-qm", path)

    if target == "landed":
        git("update-ref", f"refs/remotes/origin/{target}", "HEAD")
    group = {"base_ref": f"refs/heads/{target}", "base_sha": git("rev-parse", "HEAD^")}
    github = {
        "event_name": "merge_group",
        "event": {"merge_group": group},
        "sha": git("rev-parse", "HEAD"),
    }
    ctx = {"github": github, "steps": {}}
    jobs = _workflow()["jobs"]
    steps = jobs["preflight-checks"]["steps"]
    step = next(s for s in steps if s.get("id") == "queue-base")
    fetch = next(s for s in steps if s.get("id") == "fetch-history")
    assert steps.index(fetch) < steps.index(step) < steps.index(_paths_filter_step())
    assert evaluate(step["if"], ctx)
    output = tmp_path / "outputs"
    env.update({name: evaluate(value, ctx) for name, value in step["env"].items()})
    result = subprocess.run(  # noqa: S603
        ["bash", "-eo", "pipefail", "-c", step["run"]],
        cwd=tmp_path,
        env={**env, "GITHUB_OUTPUT": str(output)},
        check=False,
    )
    if expected is None:
        assert result.returncode != 0
        return
    result.check_returncode()
    outputs = dict(line.split("=", 1) for line in output.read_text().splitlines())
    ctx["steps"]["queue-base"] = {"outputs": outputs}
    inputs = _paths_filter_step()["with"]
    base, head = (evaluate(inputs[name], ctx) for name in ("base", "ref"))
    assert base == git("rev-parse", "HEAD^^")
    paths = git("diff", "--name-only", f"{base}...{head}").splitlines()
    assert set(paths) == {lower, upper}

    def binding(job, key):
        return next(s["env"][key] for s in jobs[job]["steps"] if key in s.get("env", {}))

    dco = next(s for s in steps if s.get("id") == "dco-check")
    assert steps.index(step) < steps.index(dco)
    assert evaluate(dco["env"]["GITHUB_BASE_SHA"], ctx) == base
    assert evaluate(binding("preflight-checks", "WEB_CORE_BASE_SHA"), ctx) == base
    assert evaluate(binding("preflight-checks", "CI_IMPACT_BASE_SHA"), ctx) == base
    for job in ("preflight-checks", "preflight-gate"):
        sha = evaluate(jobs[job]["outputs"]["queue_base"], ctx)
        assert sha == base
        ctx = {"github": github, "needs": {job: {"outputs": {"queue_base": sha}}}}
        if job == "preflight-checks":
            assert evaluate(binding("preflight-gate", "DEPENDENCY_BASE"), ctx) == base

    for job in ("repo-governance", "web-full-suite-check", "web-targeted-check"):
        assert evaluate(binding(job, "CAPABILITY_GRAPH_BASE_REF"), ctx) == base
    for job in ("repo-governance", "web-full-suite-check"):
        assert evaluate(binding(job, "CI_IMPACT_BASE_SHA"), ctx) == base
    env.update(
        GITHUB_ACTIONS="true",
        GITHUB_EVENT_NAME="merge_group",
        GITHUB_EVENT_PATH=str(tmp_path / "event.json"),
        WEB_CORE_BASE_SHA=evaluate(binding("web-core-check", "WEB_CORE_BASE_SHA"), ctx),
        WEB_TARGETED_BASE_SHA=evaluate(binding("web-targeted-check", "WEB_TARGETED_BASE_SHA"), ctx),
        WEB_TARGETED_HEAD_SHA=evaluate(binding("web-targeted-check", "WEB_TARGETED_HEAD_SHA"), ctx),
    )
    assert env["WEB_TARGETED_BASE_SHA"] == env["WEB_CORE_BASE_SHA"] == base
    assert env["WEB_TARGETED_HEAD_SHA"] == head
    (tmp_path / "event.json").write_text(json.dumps(github["event"]))
    ui_base = subprocess.check_output(  # noqa: S603
        [sys.executable, ROOT / "scripts/ci/resolve-ui-contract-base.py"],
        cwd=tmp_path,
        env=env,
        text=True,
    )
    assert ui_base.strip() == base
    targeted = subprocess.check_output(  # noqa: S603
        [
            "bash",
            "-ec",
            'source "$1"; web_ci_changed_files',
            "_",
            ROOT / "scripts/ci/web-common.sh",
        ],
        cwd=tmp_path,
        env=env,
        text=True,
    )
    assert set(targeted.splitlines()) == {lower, upper}
    values = {
        name: str(any(owner.match_file(path) for path in paths)).lower()
        for name, owner in _filters().items()
    }
    lanes = _resolve_path_outputs(
        "merge_group", values, tmp_path, override=False, target=group["base_ref"]
    )
    assert (lanes["frontend"], lanes["backend"]) == expected


def test_only_dev_pull_requests_leave_unaffected_lanes_to_the_queue(tmp_path: Path) -> None:
    unaffected = {"ios_native": "false", "integration_input": "false", "mcp_input": "false"}
    cases = {
        ("pull_request", "dev"): ("false", "false", "false"),
        # The dev queue runs the deferred lanes, and keeps the native-only iOS rule.
        ("merge_group", "refs/heads/dev"): ("false", "true", "true"),
        ("pull_request", "uat"): ("true", "true", "true"),
        ("pull_request", "main"): ("true", "true", "true"),
        ("merge_group", "refs/heads/uat"): ("true", "true", "true"),
        ("merge_group", "refs/heads/main"): ("true", "true", "true"),
        ("workflow_dispatch", ""): ("true", "true", "true"),
        ("pull_request", "dev-other"): ("true", "true", "true"),
    }
    for index, ((event, target), expected) in enumerate(cases.items()):
        run_dir = tmp_path / str(index)
        run_dir.mkdir()
        assert tuple(_core_outputs(event, target, run_dir, **unaffected).values()) == expected, (
            event,
            target,
        )
    # A touched or unknown input always runs the lane.
    for index, value in enumerate(("true", "")):
        run_dir = tmp_path / f"touched-{index}"
        run_dir.mkdir()
        outputs = _core_outputs(
            "pull_request",
            "dev",
            run_dir,
            ios_native="true",
            integration_input=value,
            mcp_input=value,
        )
        assert set(outputs.values()) == {"true"}, (value, outputs)
    # A protected pull request lands through the owner route, which runs no merge
    # queue pass, so it defers nothing. An unknown owner-route answer defers nothing.
    for index, owner_route in enumerate(("true", "")):
        run_dir = tmp_path / f"owner-route-{index}"
        run_dir.mkdir()
        outputs = _core_outputs(
            "pull_request", "dev", run_dir, owner_route=owner_route, **unaffected
        )
        assert (outputs["integration_lane"], outputs["mcp_lane"]) == ("true", "true"), (
            owner_route,
            outputs,
        )


def test_a_release_train_leaves_its_product_lanes_to_the_staging_run(tmp_path: Path) -> None:
    lanes = ("frontend", "backend", "document", "ios", "android", "editor")
    for train in ("true", "false", ""):
        run_dir = tmp_path / f"train-{train}"
        run_dir.mkdir()
        outputs = _resolve_path_outputs(
            "pull_request",
            {**dict.fromkeys(lanes, "true"), "STAGING_TRAIN": train},
            run_dir,
            override=False,
            target="uat",
        )
        expected = "false" if train == "true" else "true"
        assert {lane: outputs[lane] for lane in lanes} == dict.fromkeys(lanes, expected), train
    steps = _workflow()["jobs"]["preflight-checks"]["steps"]
    condition = next(s for s in steps if s.get("id") == "resolve")["env"]["STAGING_TRAIN"]
    for bound in (
        "github.base_ref == 'uat'",
        "startsWith(github.head_ref, 'train/')",
        "head.repo.full_name == github.repository",
        "!github.event.pull_request.draft",
    ):
        assert bound in condition


def test_deferrable_lane_inputs_cover_what_the_lanes_own() -> None:
    filters = _filters()
    ios, ios_native = filters["ios"], filters["ios_native"]
    for path in (
        "hushh-webapp/ios/App/App.xcodeproj/project.pbxproj",
        "hushh-webapp/capacitor.config.ts",
    ):
        assert ios_native.match_file(path) and ios.match_file(path), path
    for path in ("hushh-webapp/package-lock.json", "hushh-webapp/lib/firebase/auth-context.tsx"):
        assert ios.match_file(path) and not ios_native.match_file(path), path

    script = _read("scripts/ci/account-deletion-check.sh")
    owned = {f"hushh-webapp/{p}" for p in re.findall(r"__tests__/[\w./-]+\.tsx?", script)}
    backend = set(re.findall(r"tests/[\w./-]+\.py", script))
    assert len(owned) >= 8 and len(backend) >= 12
    # Nothing is lost while the lane waits: every backend file it runs is also in
    # the manifest, which the queue always runs in full.
    manifest = set(_read("consent-protocol/scripts/test-ci.manifest.txt").splitlines())
    assert backend <= manifest, backend - manifest
    for path in (
        "scripts/ci/account-deletion-check.sh",
        "consent-protocol/db/migrations/999_new.sql",
        "hushh-webapp/lib/flows/delete-account.ts",
        "deploy/frontend.cloudbuild.yaml",
    ):
        assert filters["integration_input"].match_file(path), path
    for path in ("packages/hushh-mcp/package.json", "consent-protocol/mcp_server.py"):
        assert filters["mcp_input"].match_file(path), path
    for name in ("integration_input", "mcp_input"):
        assert filters[name].match_file(".github/workflows/ci.yml")
        assert not filters[name].match_file("hushh-webapp/components/goals/goals-workspace.tsx")


def _governance_plan(paths: tuple[str, ...]) -> dict:
    env = {
        **os.environ,
        "CI_VALIDATION_LEVEL": "focused",
        "CI_CHANGED_FILES": "\n".join(paths),
    }
    env.pop("CI_CHANGED_FILES_FILE", None)
    # These fixtures check standalone Governance ownership without the hosted Protocol lane.
    env.pop("CI_PROTOCOL_CONTROLLER_OWNER", None)
    result = subprocess.run(  # noqa: S603 - invokes the repository's fixed governance selector
        [sys.executable, str(ROOT / "scripts/ci/repo_governance_plan.py"), "--plan"],
        cwd=ROOT,
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode in (0, 2), result.stderr
    return yaml.safe_load(result.stdout)


@cache
def _tracked_files() -> tuple[str, ...]:
    listing = subprocess.run(  # noqa: S603 - fixed argv, read-only
        ["git", "ls-files", "-z"],  # noqa: S607
        cwd=ROOT,
        check=True,
        capture_output=True,
    ).stdout.decode("utf-8")
    return tuple(path for path in listing.split("\0") if path)


@cache
def _scripts_ci_files() -> tuple[str, ...]:
    return tuple(
        path
        for path in _tracked_files()
        if path.startswith(SCRIPTS_CI) and "/" not in path[len(SCRIPTS_CI) :]
    )


@cache
def _reference_re() -> re.Pattern[str]:
    names = sorted((Path(p).name for p in _scripts_ci_files()), key=len, reverse=True)
    return re.compile(r"(?<![\w.-])(" + "|".join(re.escape(n) for n in names) + r")(?![\w.-])")


def _referenced_scripts(text: str) -> set[str]:
    return {SCRIPTS_CI + name for name in _reference_re().findall(text)}


def _read(path: str) -> str:
    return (ROOT / path).read_text(encoding="utf-8", errors="replace")


@cache
def _stage_scripts() -> dict[str, frozenset[str]]:
    stages: dict[str, frozenset[str]] = {}
    for names, body in STAGE_ARM_RE.findall(_read(ORCHESTRATOR)):
        for name in names.split("|"):
            stages[name] = frozenset(_referenced_scripts(body))
    assert {"web-core", "web-targeted", "protocol", "integration"} <= set(stages), (
        f"Could not read orchestrate.sh's run_stage arms; found {sorted(stages)}"
    )
    return stages


def _closure(entry: set[str]) -> set[str]:
    # orchestrate.sh names every stage, so its text is never followed; its
    # stages are resolved explicitly from the orchestrate.sh <stage> call.
    seen: set[str] = set()
    pending = list(entry)
    while pending:
        script = pending.pop()
        if script in seen:
            continue
        seen.add(script)
        if script == ORCHESTRATOR:
            continue
        pending.extend(_referenced_scripts(_read(script)) - seen)
    return seen


def _lane_jobs() -> dict[str, set[str]]:
    jobs: dict[str, set[str]] = {}
    for name, job in _workflow()["jobs"].items():
        lanes = set(LANE_OUTPUT_RE.findall(str(job.get("if") or "")))
        if lanes:
            jobs[name] = lanes
    return jobs


def _job_scripts(job: str) -> set[str]:
    entry: set[str] = set()
    for step in _workflow()["jobs"][job]["steps"]:
        run = str(step.get("run") or "")
        entry |= _referenced_scripts(run)
        for stage in ORCHESTRATE_RE.findall(run):
            entry |= _stage_scripts()[stage]
    return _closure(entry)


def test_negated_patterns_use_the_exclusion_aware_quantifier() -> None:
    # Under the default 'some', a '!' pattern MATCHES every file it does not
    # name, which would schedule that lane for almost any change.
    negated = [p for lines in _filter_patterns().values() for p in lines if p.startswith("!")]
    if negated:
        quantifier = _paths_filter_step()["with"].get("predicate-quantifier")
        assert quantifier == "some-with-excludes", (
            f"Filters use negated patterns {negated} but predicate-quantifier is {quantifier!r}"
        )


@pytest.mark.parametrize(
    "path,ios,android",
    [
        ("hushh-webapp/app/login/page.tsx", "false", "false"),
        ("consent-protocol/config/email-auth/risk-manifest.json", "false", "false"),
        ("hushh-webapp/ios/App/App/AppDelegate.swift", "true", "false"),
        ("hushh-webapp/android/app/build.gradle", "false", "true"),
        ("hushh-webapp/lib/capacitor/index.ts", "true", "true"),
        ("hushh-webapp/package-lock.json", "true", "true"),
    ],
)
def test_release_core_keeps_native_work_affected(path, ios, android, tmp_path):
    outputs = {name: str(owner.match_file(path)).lower() for name, owner in _filters().items()}
    resolved = _resolve_path_outputs(
        "workflow_dispatch", outputs, tmp_path, override=False, level="release"
    )
    assert all(resolved[name] == "true" for name in ("frontend", "backend", "document"))
    assert resolved["ios"] == ios
    assert resolved["android"] == android


def _auth_health_decision(paths, tmp_path, event="pull_request", override=False):
    filters = _filters()
    outputs = {
        name: str(any(filters[name].match_file(path) for path in paths)).lower()
        for name in _filter_patterns()
    }
    return outputs, _resolve_path_outputs(event, outputs, tmp_path, override=override)


def test_auth_health_paths_are_exact_and_schedule_registered_tests(
    tmp_path: Path,
) -> None:
    patterns = _filter_patterns()
    assert set(patterns["auth_health"]) == AUTH_HEALTH_PATHS
    assert {
        pattern[1:] for pattern in patterns["non_auth_health"] if pattern.startswith("!")
    } == AUTH_HEALTH_PATHS

    for changed_paths in ((path,) for path in sorted(AUTH_HEALTH_PATHS)):
        outputs, resolved = _auth_health_decision(changed_paths, tmp_path)
        assert outputs["auth_health"] == "true", changed_paths
        assert outputs["non_auth_health"] == "false", changed_paths
        assert resolved["auth_health_only"] == "true", changed_paths
        if (
            changed_paths[0] in AUTH_HEALTH_TESTS
            and changed_paths[0] != "consent-protocol/tests/test_auth_health_inventory.py"
        ):
            assert outputs["backend"] == "true", changed_paths


def test_auth_health_selection_falls_back_for_mixed_unknown_and_non_pr_paths(
    tmp_path: Path,
) -> None:
    mixed = (
        AUTH_HEALTH_SOURCE,
        "hushh-webapp/app/page.tsx",
        "hushh-webapp/package-lock.json",
        "consent-protocol/db/schema.sql",
        "consent-protocol/migrations/0001_example.sql",
        "consent-protocol/pyproject.toml",
        "consent-protocol/uv.lock",
        ".github/workflows/ci.yml",
        "docs/unknown-health-neighbor.md",
    )
    for changed_paths in ((), mixed):
        outputs, resolved = _auth_health_decision(changed_paths, tmp_path)
        assert resolved["auth_health_only"] == "false", changed_paths
        if changed_paths:
            assert outputs["non_auth_health"] == "true", changed_paths
            assert outputs["backend"] == "true", changed_paths

    unknown_code = ("scripts/ci/unknown-health-neighbor.py",)
    outputs, resolved = _auth_health_decision(unknown_code, tmp_path)
    assert outputs["auth_health"] == "false"
    assert outputs["non_auth_health"] == "true"
    assert outputs["backend"] == "false"
    assert resolved["auth_health_only"] == "false"
    plan = _governance_plan(unknown_code)
    assert "unrecognized scripts owner path" in plan["selection_error"]
    assert set(plan["selected_groups"]) >= {"controller", "retention", "agent"}

    for event in ("push", "workflow_dispatch", "merge_group"):
        _, resolved = _auth_health_decision((AUTH_HEALTH_SOURCE,), tmp_path, event)
        assert resolved["auth_health_only"] == "false", event


def test_auth_health_focus_runs_through_required_governance(tmp_path: Path) -> None:
    exact_outputs, _ = _auth_health_decision((AUTH_HEALTH_SOURCE,), tmp_path)
    dispatch = _resolve_path_outputs("workflow_dispatch", exact_outputs, tmp_path, override=True)
    assert dispatch["auth_health_only"] == "false"
    assert all(
        dispatch[lane] == "true" for lane in ("frontend", "backend", "ios", "android", "editor")
    )
    jobs = _workflow()["jobs"]
    preflight = jobs["preflight-checks"]
    protected_step = next(
        step for step in preflight["steps"] if step.get("name") == "Verify protected pipeline edits"
    )
    assert protected_step["if"] == "github.event_name == 'pull_request'"
    assert protected_step["env"]["GH_TOKEN"] == "${{ github.token }}"
    assert "python3 scripts/ci/verify-protected-pipeline-edits.py" in protected_step["run"]
    assert "id-token" not in (preflight.get("permissions") or {})
    governance = jobs["repo-governance"]
    assert governance["needs"] == ["preflight-gate"]
    # Run after preflight passes and allow self-bootstrapping Cloud Build offload without secrets.
    assert " ".join(str(governance["if"]).split()) == (
        "!cancelled() && needs['preflight-gate'].result == 'success' && "
        "!(needs['preflight-gate'].outputs.compute == 'cloudbuild' && "
        "contains(needs['preflight-gate'].outputs.mirrored_lanes, ',repo-governance,'))"
    )
    steps = governance["steps"]
    setup = next(
        i
        for i, step in enumerate(steps)
        if step.get("uses") == "./consent-protocol/.github/actions/setup-python-uv"
    )
    focused = next(step for step in steps if step.get("name") == "Run exact auth-health contracts")
    assert setup < steps.index(focused)
    assert focused["if"] == "needs['preflight-gate'].outputs.auth_health == 'true'"
    assert set(focused["run"].split()[4:]) == {
        path.removeprefix("consent-protocol/") for path in AUTH_HEALTH_TESTS
    }
    assert preflight["outputs"]["auth_health"] == "${{ steps.filter.outputs.auth_health }}"
    assert (
        jobs["preflight-gate"]["outputs"]["auth_health"]
        == "${{ needs['preflight-checks'].outputs.auth_health }}"
    )

    # A CI edit must not hide the observer owner or select unrelated DB suites.
    mixed_outputs, mixed = _auth_health_decision(
        (
            "deploy/observability/auth_health_inventory.py",
            "consent-protocol/tests/test_auth_health_inventory.py",
            ".github/workflows/ci.yml",
        ),
        tmp_path,
    )
    assert mixed["auth_health_only"] == "false"
    assert mixed_outputs["auth_health"] == "true"
    assert mixed_outputs["backend"] == "false"
    auto_outputs, auto = _auth_health_decision(
        ("deploy/observability/auth_health_inventory.py",), tmp_path, "workflow_dispatch"
    )
    assert auto_outputs["auth_health"] == "true"
    assert auto["auth_health_only"] == "false"
    schema_outputs, schema = _auth_health_decision(
        ("consent-protocol/tests/test_auth_health_inventory.py", "consent-protocol/db/schema.sql"),
        tmp_path,
    )
    assert schema_outputs["backend"] == "true"
    assert schema["auth_health_only"] == "false"

    backend_output = jobs["preflight-gate"]["outputs"]["backend"]
    assert backend_output == "${{ needs['preflight-checks'].outputs.backend_required }}"
    required = preflight["outputs"]["backend_required"]
    assert (
        required
        == "${{ github.event_name == 'pull_request' && (github.event.pull_request.draft || steps.resolve.outputs.auth_health_only == 'true') && 'false' || steps.resolve.outputs.backend }}"
    )
    governance_step = next(
        step
        for step in jobs["repo-governance"]["steps"]
        if step.get("name") == "Run repo governance checks"
    )
    assert (
        governance_step["env"]["CI_PROTOCOL_CONTROLLER_OWNER"]
        == "${{ inputs.production_recovery_sha == '' && needs['preflight-gate'].outputs.backend || 'false' }}"
    )
    assert governance_step["env"]["CI_PROTECTED_PIPELINE_CHECKED_IN_PREFLIGHT"] == "1"
    assert "GH_TOKEN" not in governance_step["env"]
    assert jobs["preflight-gate"]["needs"] == ["preflight-checks"]


def test_browser_prose_does_not_hide_backend_contract_changes() -> None:
    backend = _filters()["backend"]
    reference = "consent-protocol/docs/reference/private-browser-runtime.md"
    runtime = "consent-protocol/hushh_mcp/services/pod_binding_service.py"
    assert not backend.match_file(reference)
    assert not backend.match_file("consent-protocol/docs/reference/agent-development.md")
    for path in (
        "consent-protocol/docs/reference/env-vars.md",
        "consent-protocol/docs/reference/future-document.md",
        "consent-protocol/docs/example.py",
        "consent-protocol/docs/schema.json",
        runtime,
    ):
        assert backend.match_file(path), path
    assert any(backend.match_file(path) for path in (reference, runtime))
    assert not backend.match_file("scripts/ci/protocol-check.sh")
    assert not backend.match_file(".github/workflows/ci.yml")


def test_dev_cloud_removal_operator_stays_with_its_functional_backend_owner() -> None:
    path = "scripts/ops/recover_dev_cloud_removal.py"
    assert _filters()["backend"].match_file(path)
    plan = _governance_plan((path,))
    assert plan["selection_error"] is None
    assert plan["selected_groups"] == []
    unknown = _governance_plan(("scripts/ops/new_unowned_removal.py",))
    assert "unrecognized scripts owner path" in unknown["selection_error"]


def test_engineering_judge_contract_keeps_full_coverage_without_backend_selection() -> None:
    path = "consent-protocol/tests/test_memory_judge.py"
    backend = _filters()["backend"]
    assert not backend.match_file(path)
    assert backend.match_file("consent-protocol/scripts/ops/memory_judge.py")
    assert backend.match_file("consent-protocol/tests/test_new_runtime_contract.py")
    assert backend.match_file("consent-protocol/hushh_mcp/services/app_intelligence_runtime.py")
    assert backend.match_file("consent-protocol/config/capability_graph_evolution.v1.json")
    assert backend.match_file("consent-protocol/scripts/unknown_runtime_compiler.py")
    assert not backend.match_file("consent-protocol/scripts/generate_capability_graph.py")
    assert not backend.match_file("consent-protocol/tests/helpers/capability_graph_fixture.py")
    plan = _governance_plan((path,))
    assert plan["selection_error"] is None
    assert plan["selected_groups"] == ["agent"]
    commands = {row["id"]: row["argv"] for row in plan["commands"]}
    assert commands["memory-judge-contracts"][-1] == path
    assert "protocol-check" not in commands


def _uncovered_deletion_release_inputs(filters: dict[str, _Filter]) -> set[str]:
    paths = set(DELETION_RELEASE_INPUTS) | {
        path for path in _tracked_files() if path.startswith("deploy/account-deletion/")
    }
    assert any(path.startswith("deploy/account-deletion/") for path in paths)
    assert all((ROOT / path).is_file() for path in paths)
    focused = {
        "scripts/ops/sync_backend_runtime_secrets.py",
        "scripts/ops/runtime_config_retention.py",
        "scripts/ops/upsert_gcp_secret.py",
        "scripts/ops/prune_gcp_secret_versions.py",
    }
    for path in focused:
        assert not filters["backend"].match_file(path), path
        plan = _governance_plan((path,))
        assert plan["selection_error"] is None
        commands = {row["id"]: row["argv"] for row in plan["commands"]}
        assert "account-deletion-release-workflow" in commands
        assert (
            "consent-protocol/tests/test_runtime_config_retention.py"
            in commands["release-controller-contracts"]
        )
    return {path for path in paths - focused if not filters["backend"].match_file(path)}


def test_environment_only_deletion_inputs_schedule_the_required_backend_lane() -> None:
    missing = _uncovered_deletion_release_inputs(_filters())
    assert not missing, (
        f"Deletion runtime/release edits can skip Protocol and Integration: {missing}"
    )


def test_deploy_workflow_edits_select_controller_contract_without_backend_lane() -> None:
    backend = _filters()["backend"]
    for path in DELETION_RELEASE_WORKFLOWS:
        assert not backend.match_file(path), path
        plan = _governance_plan((path,))
        assert plan["selection_error"] is None
        assert plan["selected_groups"] == ["controller"]
        selected = {row["id"] for row in plan["commands"]}
        assert "account-deletion-release-workflow" in selected

    promotion_plan = _governance_plan(("scripts/ci/promotion_approval.py",))
    assert promotion_plan["selection_error"] is None
    assert promotion_plan["selected_groups"] == ["controller"]
    assert "account-deletion-release-workflow" in {row["id"] for row in promotion_plan["commands"]}


def test_push_hook_uses_its_governance_owner_without_backend_fanout(tmp_path: Path) -> None:
    hook = "consent-protocol/ops/monorepo/pre-push.sh"
    changed = (
        hook,
        "scripts/ci/test_check_main_sync.py",
        ".agents/skills/repo-operations/references/maintainer-branch-freshness.md",
    )
    _, resolved = _auth_health_decision(changed, tmp_path)
    assert all(resolved[lane] == "false" for lane in ("frontend", "backend", "ios", "android"))
    plan = _governance_plan(changed)
    assert plan["selection_error"] is None
    commands = {row["id"]: row["argv"] for row in plan["commands"]}
    assert commands["main-sync"] == ["python3", "scripts/ci/test_check_main_sync.py"]

    for runtime in (
        "consent-protocol/ops/monorepo/unknown-runtime.sh",
        "consent-protocol/hushh_mcp/runtime_settings.py",
        "consent-protocol/db/schema.sql",
        "consent-protocol/migrations/0001_example.sql",
    ):
        _, mixed = _auth_health_decision((*changed, runtime), tmp_path)
        assert mixed["backend"] == "true", runtime


def test_production_emergency_authority_test_is_controller_owned_not_backend() -> None:
    path = "consent-protocol/tests/test_production_emergency.py"
    backend = _filters()["backend"]
    assert not backend.match_file(path)
    assert backend.match_file("consent-protocol/tests/test_server_startup_guards.py")

    manifest = (ROOT / "consent-protocol/scripts/test-ci.manifest.txt").read_text()
    assert "tests/test_production_emergency.py" in manifest.splitlines()

    plan = _governance_plan((path,))
    assert plan["selection_error"] is None
    assert plan["selected_groups"] == ["controller"]
    commands = {row["id"]: row["argv"] for row in plan["commands"]}
    assert commands["production-emergency-authority"] == [
        "uv",
        "run",
        "--frozen",
        "--project",
        "consent-protocol",
        "python",
        "-m",
        "pytest",
        "-q",
        path,
    ]
    assert "protocol-check" not in commands


def test_restoration_fixture_inputs_select_transitive_controller_owner_only() -> None:
    backend = _filters()["backend"]
    for path in RESTORATION_FIXTURE_INPUTS:
        assert not backend.match_file(path), path
    drive_suite = "consent-protocol/tests/test_prod_drive_deploy_contract.py"
    assert not backend.match_file(drive_suite)
    for path in (
        "consent-protocol/tests/test_phone_schema_origin.py",
        "consent-protocol/tests/test_phone_schema_history_compatibility.py",
        "consent-protocol/hushh_mcp/services/account_deletion_service.py",
        "consent-protocol/db/schema.sql",
        "consent-protocol/migrations/20261001_example.sql",
    ):
        assert backend.match_file(path), path

    plan = _governance_plan(RESTORATION_FIXTURE_INPUTS)
    assert plan["selection_error"] is None
    assert plan["selected_groups"] == ["controller"]
    commands = {row["id"]: row["argv"] for row in plan["commands"]}
    assert commands["production-restoration-fixture-owner"] == [
        "uv",
        "run",
        "--frozen",
        "--project",
        "consent-protocol",
        "python",
        "-m",
        "pytest",
        "-q",
        *RESTORATION_FIXTURE_OWNER_TESTS,
    ]
    assert "protocol-check" not in commands
    assert "cloudrun-retention" not in commands
    assert drive_suite in commands["release-controller-contracts"]
    drive_plan = _governance_plan((drive_suite,))
    assert drive_plan["selection_error"] is None
    assert drive_plan["selected_groups"] == ["controller"]
    assert any(
        row["id"] == "release-controller-contracts" and drive_suite in row["argv"]
        for row in drive_plan["commands"]
    )


def test_route_metadata_keeps_web_ownership_without_unrelated_document_webkit() -> None:
    filters = _filters()
    metadata = "hushh-webapp/lib/navigation/app-route-layout.contract.json"
    assert filters["frontend"].match_file(metadata)
    assert not filters["document"].match_file(metadata)
    for runtime in (
        "hushh-webapp/lib/navigation/web-history-back.ts",
        "hushh-webapp/lib/navigation/app-route-layout.ts",
        "hushh-webapp/lib/auth/account-session.ts",
        "hushh-webapp/lib/crypto/record.ts",
    ):
        assert filters["document"].match_file(runtime), runtime
        assert any(filters["document"].match_file(p) for p in (metadata, runtime))


def test_document_delivery_ci_contract_paths_select_controller_owner_not_backend() -> None:
    paths = (
        "consent-protocol/tests/helpers/document_delivery_ci.py",
        "consent-protocol/tests/test_uat_deploy_parallelism.py",
    )
    backend = _filters()["backend"]
    manifest = (ROOT / "consent-protocol/scripts/test-ci.manifest.txt").read_text()
    assert "tests/test_uat_deploy_parallelism.py" in manifest.splitlines()

    for path in paths:
        assert not backend.match_file(path), path
        plan = _governance_plan((path,))
        assert plan["selection_error"] is None
        assert plan["selected_groups"] == ["controller"]
        commands = {row["id"]: row["argv"] for row in plan["commands"]}
        assert commands["uat-deploy-parallelism"] == [
            "uv",
            "run",
            "--frozen",
            "--project",
            "consent-protocol",
            "python",
            "-m",
            "pytest",
            "-q",
            "consent-protocol/tests/test_uat_deploy_parallelism.py",
        ]
        assert "protocol-check" not in commands

    # The actual browser behavior owner stays in the application backend lane.
    assert backend.match_file("consent-protocol/tests/services/test_document_delivery_browser.py")


def test_deletion_selection_guard_rejects_excluded_release_and_runtime_inputs() -> None:
    excluded = {
        "deploy/account-deletion/activate_release.py",
        "deploy/backend.cloudbuild.yaml",
        "scripts/ops/passkey_domain_policy.py",
    }
    patterns = _filter_patterns()
    patterns["backend"] += ["!" + path for path in sorted(excluded)]
    assert _uncovered_deletion_release_inputs(_filters(patterns)) == excluded


def test_lane_discovery_finds_every_path_filtered_lane() -> None:
    jobs = _lane_jobs()
    for job, lanes in EXPECTED_JOBS.items():
        assert jobs.get(job) == lanes, (
            f"{job} should be scheduled by {lanes}, found {jobs.get(job)}"
        )
    assert _job_scripts("web-targeted-check") >= {
        ORCHESTRATOR,
        "scripts/ci/web-targeted-check.sh",
        "scripts/ci/web-common.sh",
    }
    assert _job_scripts("web-full-suite-check") >= {
        ORCHESTRATOR,
        "scripts/ci/web-full-suite-check.sh",
        "scripts/ci/web-common.sh",
    }
    assert _job_scripts("integration-check") >= {
        "scripts/ci/integration-check.sh",
        "scripts/ci/account-deletion-check.sh",
        "scripts/ci/resolve-uat-verification-plan.py",
        "scripts/ci/pkm-upgrade-gate.sh",
        "scripts/ci/pkm-runtime-audit.sh",
    }


def test_ci_helpers_use_source_aware_governance_instead_of_broad_app_lanes() -> None:
    filters = _filters()
    scripts = _scripts_ci_files()
    assert scripts
    assert not any(
        filters[lane].match_file(path) for path in scripts for lane in ("frontend", "backend")
    ), "CI-only helpers must not fan out into application lanes"

    plan = _governance_plan(scripts)
    if plan["selection_error"]:
        # Any unclassified helper forces the full regression set; it cannot
        # disappear just because it is no longer a frontend/backend trigger.
        assert set(plan["selected_groups"]) >= {"controller", "retention", "agent"}
    else:
        assert set(plan["selected_groups"]) <= {"controller", "retention", "agent"}


def test_unknown_ci_helper_is_a_fail_closed_negative_control() -> None:
    plan = _governance_plan(("scripts/ci/new-unowned-check.py",))
    assert (
        plan["selection_error"]
        == "unrecognized scripts owner path: scripts/ci/new-unowned-check.py"
    )
    assert set(plan["selected_groups"]) == {"controller", "retention", "agent"}


def test_public_email_risk_data_has_real_integrity_and_policy_ownership():
    paths = (
        "consent-protocol/config/email-auth/disposable-domains.txt",
        "consent-protocol/config/email-auth/risk-manifest.json",
    )
    filters = _filters()
    for path in paths:
        assert not filters["backend"].match_file(path)
        plan = _governance_plan((path,))
        assert plan["selected_groups"] == ["controller"]
        commands = {check["id"]: check["argv"] for check in plan["commands"]}
        assert "email-risk-artifact-integrity" in commands
        assert commands["email-risk-policy-contracts"][-2:] == [
            "consent-protocol/tests/services/test_email_auth_postgres.py::test_domain_admission_requires_usable_safe_mail_route",
            "consent-protocol/tests/services/test_email_auth_postgres.py::test_required_risk_expiry_must_be_finite",
        ]
    unrelated = _governance_plan((".github/workflows/ci.yml",))
    assert not {"email-risk-artifact-integrity", "email-risk-policy-contracts"}.intersection(
        check["id"] for check in unrelated["commands"]
    )
    for path in (
        "consent-protocol/config/email-auth/unknown-risk-input.txt",
        "consent-protocol/config/email-auth/LICENSE-disposable-domains.txt",
        "consent-protocol/hushh_mcp/services/email_auth/domain_policy.py",
        "consent-protocol/tests/services/test_email_auth_postgres.py",
        "consent-protocol/db/migrations/359_independent_email_otp.sql",
    ):
        assert filters["backend"].match_file(path), path


@pytest.mark.parametrize("fault", ["valid", "tampered", "redirected"])
def test_public_email_risk_integrity_command_checks_the_actual_blob(tmp_path, fault):
    import json

    plan = _governance_plan(("consent-protocol/config/email-auth/risk-manifest.json",))
    command = next(
        check["argv"]
        for check in plan["commands"]
        if check["id"] == "email-risk-artifact-integrity"
    )
    program = command[command.index("-c") + 1]
    protocol = tmp_path / "consent-protocol"
    source = ROOT / "consent-protocol/config/email-auth"
    data = protocol / "config/email-auth"
    data.mkdir(parents=True)
    (protocol / "hushh_mcp").symlink_to(
        ROOT / "consent-protocol/hushh_mcp", target_is_directory=True
    )
    manifest = json.loads((source / "risk-manifest.json").read_text())
    (data / manifest["file"]).write_bytes(
        (source / manifest["file"]).read_bytes()
        + (b"tampered.invalid\n" if fault == "tampered" else b"")
    )
    (data / manifest["license"]).write_bytes((source / manifest["license"]).read_bytes())
    if fault == "redirected":
        manifest["file"] = "another-input.txt"
    (data / "risk-manifest.json").write_text(json.dumps(manifest))
    result = subprocess.run(  # noqa: S603 - actual authored integrity command, isolated public fixture
        [sys.executable, "-c", program], cwd=tmp_path, capture_output=True, text=True, check=False
    )
    assert (result.returncode == 0) is (fault == "valid"), result.stderr
    if fault == "tampered":
        assert "digest mismatch" in result.stderr
    elif fault == "redirected":
        assert "unowned input" in result.stderr


def test_worker_cli_fixture_keeps_both_consumer_suites_in_its_controller_owner():
    helper = "consent-protocol/tests/helpers/drive_worker_gcloud.py"
    consumers = {
        "consent-protocol/tests/test_drive_work_drain_scheduler_contract.py",
        "consent-protocol/tests/test_drive_worker_release_rollback.py",
    }
    observed = set()
    for path in (ROOT / "consent-protocol/tests").rglob("test_*.py"):
        source = path.read_text()
        if "drive_worker_gcloud" not in source:
            continue
        for node in ast.walk(ast.parse(source)):
            if (
                isinstance(node, ast.ImportFrom)
                and (
                    node.module == "tests.helpers.drive_worker_gcloud"
                    or node.module == "tests.helpers"
                    and any(item.name == "drive_worker_gcloud" for item in node.names)
                )
                or isinstance(node, ast.Import)
                and any(item.name == "tests.helpers.drive_worker_gcloud" for item in node.names)
            ):
                observed.add(str(path.relative_to(ROOT)))

    assert observed == consumers
    filters = _filters()
    for path in (helper, *consumers):
        assert not filters["backend"].match_file(path)
        plan = _governance_plan((path,))
        commands = {check["id"]: check["argv"] for check in plan["commands"]}
        assert consumers.issubset(commands["release-controller-contracts"])
    assert filters["backend"].match_file("consent-protocol/tests/helpers/unknown_worker_gcloud.py")
    launcher_plan = _governance_plan(("deploy/drive/deploy_worker_service.sh",))
    controller = next(
        check
        for check in launcher_plan["commands"]
        if check["id"] == "release-controller-contracts"
    )
    assert "consent-protocol/tests/test_database_connection_ceiling.py" in controller["argv"]


def test_release_controller_fixtures_keep_coverage_without_backend_database_lanes(
    monkeypatch,
) -> None:
    # A real backend job must not change these hypothetical path-plan inputs.
    monkeypatch.setenv("GITHUB_ACTIONS", "true")
    monkeypatch.setenv("GITHUB_EVENT_NAME", "pull_request")
    monkeypatch.setenv("CI_PROTOCOL_CONTROLLER_OWNER", "true")
    paths = (
        "consent-protocol/tests/test_secret_metadata_inventory.py",
        "consent-protocol/tests/test_managed_provider_collection.py",
        "consent-protocol/tests/test_ci_status_gate_fails_closed.py",
        "consent-protocol/tests/test_testflight_backend_provenance_runs_before_macos.py",
        "consent-protocol/tests/test_pwm_runtime_probe.py",
        "consent-protocol/tests/scripts/test_trust_failure_verdict.py",
        "consent-protocol/tests/scripts/test_probe_drive_activity_planner.py",
        "consent-protocol/tests/scripts/test_readiness_exam_runner.py",
        "consent-protocol/tests/test_vertex_capability_probe.py",
        "consent-protocol/tests/scripts/test_managed_provider_receipt.py",
        "consent-protocol/tests/test_capability_graph_gate_compares_against_base.py",
        "consent-protocol/tests/test_capability_graph_dev_phone_history.py",
        "consent-protocol/tests/test_location_workflow_compatibility.py",
        "consent-protocol/tests/test_runtime_config_retention.py",
        "consent-protocol/tests/test_plg_deploy_bindings.py",
        "consent-protocol/tests/test_azure_runtime_config_wiring.py",
        "consent-protocol/tests/test_nws_nearby_runtime_config_wiring.py",
        "consent-protocol/tests/test_runtime_settings_maps.py",
        "consent-protocol/tests/test_uat_application_selection.py",
        "consent-protocol/tests/test_direct_uat_acceptance.py",
        "consent-protocol/tests/test_advisors_runtime_config_wiring.py",
        "consent-protocol/tests/test_cloudbuild_step_arg_limit.py",
        "consent-protocol/tests/test_dark_sandbox_route.py",
        "consent-protocol/tests/test_dev_release_classification.py",
        "consent-protocol/tests/test_frontend_prebuilt_image_contract.py",
        "consent-protocol/tests/test_hushh_tech_runtime_config.py",
        "consent-protocol/tests/test_insurance_agents_runtime_config_wiring.py",
        "consent-protocol/tests/test_one_location_read_only_runtime_config.py",
        "consent-protocol/tests/test_pkm_answer_config.py",
        "consent-protocol/tests/test_account_generation_admission_deploy.py",
        "consent-protocol/tests/test_azure_pod_release_publish_step.py",
        "consent-protocol/tests/test_calendar_followup_scheduler_contract.py",
        "consent-protocol/tests/test_cloud_run_image_resolution.py",
        "consent-protocol/tests/test_commerce_preview_bootstrap.py",
        "consent-protocol/tests/test_commerce_preview_target.py",
        "consent-protocol/tests/test_curated_connector_deploy_wiring.py",
        "consent-protocol/tests/test_deploy_sha_gate_payload_size.py",
        "consent-protocol/tests/test_dev_candidate_gate.py",
        "consent-protocol/tests/test_drive_scheduler_set_snapshot.py",
        "consent-protocol/tests/test_drive_v1_worker_lane.py",
        "consent-protocol/tests/test_drive_work_drain_scheduler_contract.py",
        "consent-protocol/tests/test_drive_worker_release_rollback.py",
        "consent-protocol/tests/test_prod_drive_deploy_contract.py",
        "consent-protocol/tests/test_protected_document_release_contract.py",
        "consent-protocol/tests/test_database_connection_ceiling.py",
        "consent-protocol/tests/test_feed_stream_capacity_contract.py",
        "consent-protocol/tests/test_gmail_information_request_release_contract.py",
        "consent-protocol/tests/test_hushh_tech_client_migration.py",
        "consent-protocol/tests/test_kai_analyze_durable_run_store_deploy_parity.py",
        "consent-protocol/tests/test_one_wallet_card_deploy_parity.py",
        "consent-protocol/tests/test_phone_schema_legacy_job.py",
        "consent-protocol/tests/test_pkm_v7_recovery_migration.py",
        "consent-protocol/tests/test_plg_qualification_producer.py",
        "consent-protocol/tests/test_plg_qualification_bootstrap.py",
        "consent-protocol/tests/test_plg_qualification_acceptance.py",
        "consent-protocol/tests/test_plg_qualification_candidate.py",
        "consent-protocol/tests/test_scheduled_mail_scheduler_contract.py",
        "consent-protocol/tests/test_uat_connector_rollout_contract.py",
        "consent-protocol/tests/test_uat_deploy_no_traffic_contract.py",
        "consent-protocol/tests/test_uat_frontend_image_handoff.py",
        "consent-protocol/tests/test_uat_kai_regression_smoke.py",
        "consent-protocol/tests/test_dco_history_sync.py",
        "consent-protocol/tests/test_managed_vertex_readiness_script.py",
        "consent-protocol/tests/test_one_chat_service_only_release.py",
        "consent-protocol/tests/test_deployment_security.py",
        "consent-protocol/tests/test_native_ship_artifact_workflows.py",
        "consent-protocol/tests/test_uat_backend_image_promotion.py",
        "consent-protocol/tests/test_predecessor_acceptance_contract.py",
        "consent-protocol/tests/scripts/test_readiness_exam_measurement.py",
        "consent-protocol/tests/scripts/test_readiness_exam_premerge.py",
    )
    dedicated = "consent-protocol/tests/test_account_deletion_release_workflow.py"
    backend = _filters()["backend"]
    assert not backend.match_file(dedicated)
    assert all(not backend.match_file(path) for path in paths)
    assert backend.match_file("consent-protocol/tests/test_account_deletion_service.py")
    assert backend.match_file("consent-protocol/hushh_mcp/services/account_deletion_service.py")
    assert backend.match_file("consent-protocol/db/migrations/098_pkm_v7_recovery_foundation.sql")
    assert backend.match_file("consent-protocol/tests/test_new_runtime_contract.py")
    assert backend.match_file("consent-protocol/hushh_mcp/services/app_intelligence_runtime.py")
    assert backend.match_file("consent-protocol/config/capability_graph_evolution.v1.json")
    assert backend.match_file("consent-protocol/scripts/unknown_runtime_compiler.py")
    assert not backend.match_file("consent-protocol/scripts/generate_capability_graph.py")
    assert not backend.match_file("consent-protocol/tests/helpers/capability_graph_fixture.py")
    assert not backend.match_file("consent-protocol/scripts/verify_azure_pwm_runtime.py")
    assert not backend.match_file("consent-protocol/scripts/managed_vertex_readiness.py")
    assert not backend.match_file("consent-protocol/scripts/probe_managed_text.py")
    assert _governance_plan(("consent-protocol/scripts/probe_managed_text.py",))[
        "selected_groups"
    ] == ["controller"]
    plan = _governance_plan((*paths, dedicated))
    assert plan["selection_error"] is None
    assert plan["selected_groups"] == ["controller"]
    commands = {row["id"]: row["argv"] for row in plan["commands"]}
    assert commands["release-controller-contracts"] == [
        "uv",
        "run",
        "--frozen",
        "--project",
        "consent-protocol",
        "python",
        "-m",
        "pytest",
        "-q",
        *paths,
    ]

    for source in (
        "scripts/ops/sync_backend_runtime_secrets.py",
        "scripts/ops/runtime_config_retention.py",
        "deploy/plg/bind_secrets.sh",
        "consent-protocol/scripts/verify_managed_vertex_runtime.py",
        "consent-protocol/tests/helpers/production_runtime_profile.py",
    ):
        assert not backend.match_file(source)
        source_plan = _governance_plan((source,))
        assert source_plan["selection_error"] is None
        source_commands = {row["id"]: row["argv"] for row in source_plan["commands"]}
        assert (
            source_commands["release-controller-contracts"]
            == commands["release-controller-contracts"]
        )

    assert commands["account-deletion-release-workflow"][-1] == dedicated
    assert sum(dedicated in argv for argv in commands.values()) == 1

    # Every consumer of this inert fixture belongs to the same focused owner;
    # adding a consumer cannot silently leave fixture-only changes uncovered.
    calendar_fixture = "consent-protocol/tests/helpers/calendar_followup_scheduler.py"
    assert not backend.match_file(calendar_fixture)
    calendar_plan = _governance_plan((calendar_fixture,))
    assert calendar_plan["selection_error"] is None
    calendar_commands = {row["id"]: row["argv"] for row in calendar_plan["commands"]}
    assert (
        "consent-protocol/tests/test_calendar_followup_scheduler_contract.py"
        in calendar_commands["release-controller-contracts"]
    )

    fixture = "consent-protocol/tests/helpers/plg_qualification.py"
    assert not backend.match_file(fixture)
    fixture_plan = _governance_plan((fixture,))
    assert fixture_plan["selection_error"] is None
    assert fixture_plan["selected_groups"] == ["controller"]
    consumers = {
        path.relative_to(ROOT).as_posix()
        for path in (ROOT / "consent-protocol/tests").rglob("*.py")
        if any(
            isinstance(node, ast.ImportFrom) and node.module == "tests.helpers.plg_qualification"
            for node in ast.walk(ast.parse(path.read_text()))
        )
    }
    assert len(consumers) == 4
    assert consumers <= set(paths)
    assert backend.match_file("consent-protocol/tests/helpers/plg_runtime.py")
    assert backend.match_file("consent-protocol/tests/helpers/new.py")
    assert backend.match_file("deploy/plg/qualification_candidate.py")


def test_generated_backend_mirrors_have_required_integrity_and_reader_owner():
    backend = _filters()["backend"]
    paths = (
        "consent-protocol/contracts/kai/one-capability-graph.v1.json",
        "consent-protocol/contracts/kai/one-route-orchestration-index.v1.json",
    )
    assert all(not backend.match_file(path) for path in paths)
    assert backend.match_file("consent-protocol/contracts/kai/new-runtime-contract.json")
    assert backend.match_file("consent-protocol/hushh_mcp/services/route_orchestration_index.py")
    selection = _governance_plan(paths)
    assert selection["selection_error"] is None
    commands = {item["id"] for item in selection["commands"]}
    assert {"capability-graph-integrity", "route-index-integrity", "route-index-reader"} <= commands
