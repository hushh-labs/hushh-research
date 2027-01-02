"""CI Status Gate fails closed on any run it cannot prove green.

GitHub treats skipped required checks as passing, so exercise the real gate
against selected, blocked, skipped, failed, dispatch, and retry cases. Negative
controls require legitimately green runs to pass.
"""

from __future__ import annotations

import json
import os
import re
import shlex
import subprocess
from dataclasses import dataclass, field, replace
from functools import cache
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[2]
WORKFLOW_PATH = ROOT / ".github" / "workflows" / "ci.yml"


@pytest.mark.parametrize(
    "job,package",
    [
        ("web-full-suite-check", "zsh"),
        ("protocol-check", "postgresql-16-pgvector=0.6.0-1"),
        ("protocol-database-check", "postgresql-16-pgvector=0.6.0-1"),
    ],
)
@pytest.mark.parametrize("fail_at", ["", "update", "install"])
def test_native_prerequisites_keep_signed_fallbacks_and_install_failures_blocking(
    tmp_path, job, package, fail_at
):
    """Run the real installer against the failed runner's mirror arrangement."""
    workflow = yaml.safe_load(WORKFLOW_PATH.read_text(encoding="utf-8"))
    step = next(
        step
        for step in workflow["jobs"][job]["steps"]
        if "sudo apt-get install" in step.get("run", "")
    )
    assert step.get("continue-on-error", False) is False
    mirrors = tmp_path / "apt-mirrors.txt"
    mirrors.write_text(
        "http://azure.archive.ubuntu.com/ubuntu/ 10\n"
        "http://archive.ubuntu.com/ubuntu/ 20\n"
        "http://security.ubuntu.com/ubuntu/ 30\n",
        encoding="utf-8",
    )
    calls = tmp_path / "calls"
    script = step["run"].replace("/etc/apt/apt-mirrors.txt", shlex.quote(mirrors.as_posix()))
    stubs = r"""
sudo() {
  if [ "$1 $2" = 'sed -i' ]; then
    sed "$3" "$4" > "$4.filtered" && mv "$4.filtered" "$4"
  elif [ "$1" = apt-get ]; then
    printf '%s\n' "${*:2}" >> "$CALLS"
    # Reproduce the reported DNS failure until the unhealthy preference is removed.
    if grep -q azure.archive.ubuntu.com "$MIRRORS"; then return 100; fi
    if [ "$2" = "$FAIL_AT" ]; then return 100; fi
    if [ "$2" = install ]; then PG_INSTALLED=1; fi
  else
    return 64
  fi
}
test() {
  case "$2" in
    /usr/lib/postgresql/16/bin/initdb|/usr/share/postgresql/16/extension/vector.control)
      [ "${PG_INSTALLED:-0}" = 1 ] ;;
    *) builtin test "$@" ;;
  esac
}
"""
    result = subprocess.run(  # noqa: S603 - actual workflow script, synthetic apt/sudo.
        ["bash", "--noprofile", "--norc", "-eo", "pipefail", "-c", stubs + script],  # noqa: S607
        env={
            **os.environ,
            "MIRRORS": mirrors.as_posix(),
            "CALLS": calls.as_posix(),
            "FAIL_AT": fail_at,
            "GITHUB_ENV": (tmp_path / "github-env").as_posix(),
        },
        capture_output=True,
        text=True,
        timeout=10,
        check=False,
    )
    assert result.returncode == (100 if fail_at else 0), result.stdout + result.stderr
    assert mirrors.read_text(encoding="utf-8").splitlines() == [
        "http://archive.ubuntu.com/ubuntu/ 20",
        "http://security.ubuntu.com/ubuntu/ 30",
    ]
    assert calls.read_text(encoding="utf-8").splitlines() == (
        ["update"]
        if fail_at == "update"
        else ["update", f"install --no-install-recommends -y {package}"]
    )


@pytest.mark.parametrize(
    "job",
    ["web-full-suite-check", "protocol-check", "protocol-database-check"],
)
def test_native_prerequisites_skip_sudo_when_preinstalled_on_spot_runner(tmp_path, job):
    """Unprivileged Spot runners (NO sudo) pass cleanly when zsh/pg16 are baked in."""
    workflow = yaml.safe_load(WORKFLOW_PATH.read_text(encoding="utf-8"))
    step = next(
        step
        for step in workflow["jobs"][job]["steps"]
        if "sudo apt-get install" in step.get("run", "")
    )
    stubs = r"""
sudo() { echo "sudo must not be invoked when preinstalled" >&2; return 99; }
command() {
  if [ "$1" = "-v" ] && [ "$2" = "zsh" ]; then return 0; fi
  builtin command "$@"
}
test() {
  case "$2" in
    /usr/lib/postgresql/16/bin/initdb|/usr/share/postgresql/16/extension/vector.control)
      return 0 ;;
    *) builtin test "$@" ;;
  esac
}
"""
    github_env = tmp_path / "github-env"
    result = subprocess.run(  # noqa: S603 - actual workflow script, synthetic preinstalled stubs.
        ["bash", "--noprofile", "--norc", "-eo", "pipefail", "-c", stubs + step["run"]],  # noqa: S607
        env={
            **os.environ,
            "HUSSH_CI_LOCAL_CACHE_DIR": "/var/cache/ci",
            "GITHUB_ENV": github_env.as_posix(),
        },
        capture_output=True,
        text=True,
        timeout=10,
        check=False,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    if job != "web-full-suite-check":
        assert "HUSHH_TEST_PG_BIN=/usr/lib/postgresql/16/bin" in github_env.read_text(
            encoding="utf-8"
        )


HEAD_SHA = "c0ffee" * 6 + "c0ff"
# The lanes each path-filter output selects, as the gate must require them.
LANES = {
    "frontend": (
        "web-core-check",
        "web-targeted-check",
        "web-full-suite-check",
        "integration-check",
    ),
    "backend": (
        "protocol-check",
        "protocol-check-two",
        "protocol-check-three",
        "protocol-database-check",
        "protocol-database-check-two",
        "protocol-database-check-three",
        "protocol-database-check-four",
        "protocol-database-check-five",
        "protocol-database-check-six",
        "protocol-database-check-seven",
        "protocol-database-check-eight",
        "mcp-package-check",
        "integration-check",
    ),
    "ios": ("ios-web-export", "ios-native-check"),
    "android": ("android-native-check",),
    "editor": (),
    "document": ("integration-check",),
}
# No path filter: these must succeed on every event.
AUTHORITY = (
    "preflight-checks",
    "repo-governance",
    "preflight-gate",
)
PULL_REQUEST_ONLY: tuple[str, ...] = ()
# Backup compute: skipped unless Preflight Gate chose Cloud Build or shadow.
BACKUP_COMPUTE = ("cloudbuild-lanes",)
ALL_JOBS = sorted(
    {
        *AUTHORITY,
        *PULL_REQUEST_ONLY,
        *BACKUP_COMPUTE,
        *(lane for lanes in LANES.values() for lane in lanes),
    }
)

EXPRESSION_RE = re.compile(r"\$\{\{\s*(.*?)\s*\}\}")
NEEDS_RESULT_RE = re.compile(r"needs(?:\['([\w-]+)'\]|\.([\w-]+))\.result")
PATHS_OUTPUT_RE = re.compile(
    r"needs(?:\.paths|\['preflight-checks'\]|\['preflight-gate'\])\.outputs\.(\w+)"
)
# A Linux lane's result: the Cloud Build verdict when it ran there, else the GitHub job.
LANE_RESULT_RE = re.compile(
    r"needs\['cloudbuild-lanes'\]\.outputs\['([\w-]+)'\] \|\| needs\['([\w-]+)'\]\.result"
)


@dataclass(frozen=True)
class Run:
    event: str
    attempt: int = 1
    base_ref: str = ""
    ref: str = ""
    scope: str = ""
    inputs: dict[str, str] = field(default_factory=dict)
    outputs: dict[str, str] = field(default_factory=dict)
    results: dict[str, str] = field(default_factory=dict)
    # Per-lane verdicts Cloud Build Lanes published; empty when it was skipped.
    cloudbuild_outputs: dict[str, str] = field(default_factory=dict)

    def with_result(self, job: str, result: str) -> Run:
        return replace(self, results={**self.results, job: result})


def _selected(**outputs: bool) -> Run:
    """A green pull request into main that selects exactly `outputs`."""
    selected = {name: bool(outputs.get(name)) for name in LANES}
    required = {lane for name, on in selected.items() if on for lane in LANES[name]}
    results = {job: "success" for job in (*AUTHORITY, *PULL_REQUEST_ONLY)}
    results.update({job: "skipped" for job in BACKUP_COMPUTE})
    for lanes in LANES.values():
        for lane in lanes:
            results[lane] = "success" if lane in required else "skipped"
    return Run(
        event="pull_request",
        base_ref="main",
        outputs={
            **{name: "true" if on else "false" for name, on in selected.items()},
            "auth_health_only": "false",
            "database": "true",
            "backend_tests": "all",
            "mcp_lane": "true",
            "integration_lane": "true",
        },
        results=results,
    )


DATABASE_SHARDS = (
    "protocol-database-check",
    "protocol-database-check-two",
    "protocol-database-check-three",
    "protocol-database-check-four",
    "protocol-database-check-five",
    "protocol-database-check-six",
    "protocol-database-check-seven",
    "protocol-database-check-eight",
)


def _database_deferred(run: Run) -> Run:
    """A pull request to dev whose changes touch no database input."""
    deferred = replace(
        run,
        base_ref="dev",
        outputs={
            **run.outputs,
            "database": "false",
            "database_reason": "no database input changed",
        },
    )
    for shard in DATABASE_SHARDS:
        deferred = deferred.with_result(shard, "skipped")
    return deferred


# Lanes a pull request to dev may leave to the merge queue, with their job.
DEFERRABLE_LANES = {"mcp_lane": "mcp-package-check", "integration_lane": "integration-check"}


def _lane_deferred(run: Run, lane: str) -> Run:
    """A pull request to dev that changes none of the lane's own inputs."""
    return replace(run, base_ref="dev", outputs={**run.outputs, lane: "false"}).with_result(
        DEFERRABLE_LANES[lane], "skipped"
    )


# Full-run shards that an affected-only backend run does not need.
EXTRA_SHARDS = ("protocol-check-two", "protocol-check-three", *DATABASE_SHARDS[1:])


def _affected_only(run: Run) -> Run:
    """A pull request to dev that runs only the backend tests it can affect."""
    run = replace(run, base_ref="dev", outputs={**run.outputs, "backend_tests": "affected"})
    for shard in EXTRA_SHARDS:
        run = run.with_result(shard, "skipped")
    return run


def _dispatch(run: Run) -> Run:
    """The same lanes, dispatched with scope `auto`: no pull request job runs."""
    return replace(
        run,
        event="workflow_dispatch",
        base_ref="",
        scope="auto",
    )


EVERYTHING = _selected(**{name: True for name in LANES})
DISPATCH = _dispatch(EVERYTHING)


@cache
def _gate() -> dict:
    return yaml.safe_load(WORKFLOW_PATH.read_text(encoding="utf-8"))["jobs"]["ci-status"]


def _resolve(text: str, run: Run) -> str:
    def value(match: re.Match[str]) -> str:
        expression = match.group(1)
        if lane := LANE_RESULT_RE.fullmatch(expression):
            assert lane.group(1) == lane.group(2), expression
            return run.cloudbuild_outputs.get(lane.group(1)) or run.results[lane.group(2)]
        if needs := NEEDS_RESULT_RE.fullmatch(expression):
            return run.results[needs.group(1) or needs.group(2)]
        if output := PATHS_OUTPUT_RE.fullmatch(expression):
            return run.outputs.get(output.group(1), "")
        contexts = {
            "github.event_name": run.event,
            "github.run_attempt": str(run.attempt),
            "github.base_ref": run.base_ref,
            "github.repository": "hushh-labs/hushh-research",
            "github.sha": HEAD_SHA,
            "github.token": "stub-token",
            "inputs.scope": run.scope,
            **{
                f"inputs.{name}": run.inputs.get(name, "")
                for name in (
                    "uat_base_sha",
                    "uat_candidate_sha",
                    "uat_candidate_tree",
                    "production_recovery_sha",
                )
            },
        }
        assert expression in contexts, (
            f"CI Status Gate reads ${{{{ {expression} }}}}, which this harness does not "
            "model; teach it here before trusting a green"
        )
        return contexts[expression]

    return EXPRESSION_RE.sub(value, text)


def _run_step(step: dict, run: Run, tmp_path: Path) -> subprocess.CompletedProcess[str]:
    script = tmp_path / "step.sh"
    script.write_text(_resolve(step["run"], run), encoding="utf-8")
    env = {key: _resolve(str(value), run) for key, value in (step.get("env") or {}).items()}
    summary = tmp_path / f"step-summary-{len(list(tmp_path.glob('step-summary-*.md')))}.md"
    env["GITHUB_STEP_SUMMARY"] = str(summary)
    # GitHub runs `shell: bash` as `bash --noprofile --norc -eo pipefail {0}`.
    completed = subprocess.run(  # noqa: S603 - executes the repository's own gate script
        ["bash", "--noprofile", "--norc", "-eo", "pipefail", str(script)],  # noqa: S607
        env={**os.environ, **env},
        capture_output=True,
        text=True,
        check=False,
    )
    if summary.exists():
        completed.stdout += "\n" + summary.read_text(encoding="utf-8")
    return completed


def _verdict(run: Run, tmp_path: Path) -> tuple[bool, str]:
    """Run the gate's steps the way the runner does: in order, stopping at a failure."""
    assert set(run.results) >= set(ALL_JOBS), "the scenario must give every needed job a result"
    output = ""
    for step in _gate()["steps"]:
        # Artifact production is tested by the queue receipt owner. This harness
        # executes the actual verdict scripts, not checkout/upload actions.
        if "uses" in step or step.get("name") == "Record tested merge inputs":
            continue
        condition = step.get("if")
        if condition is not None:
            conditions = {
                "github.event_name == 'workflow_dispatch'": run.event == "workflow_dispatch",
                "github.run_attempt > 1": run.attempt > 1,
                "needs['preflight-gate'].outputs.compute == 'shadow'": (
                    run.outputs.get("compute") == "shadow"
                ),
                "github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/New_memory_architecutre'": (
                    run.event == "workflow_dispatch"
                    and run.ref == "refs/heads/New_memory_architecutre"
                ),
            }
            assert condition in conditions, f"unmodelled step condition: {condition}"
            if not conditions[condition]:
                continue
        completed = _run_step(step, run, tmp_path)
        output += completed.stdout + completed.stderr
        if completed.returncode != 0:
            return False, output
    return True, output


def _failing_runs() -> list[tuple[str, Run]]:
    runs: list[tuple[str, Run]] = []
    for name, lanes in LANES.items():
        for lane in lanes:
            for result in ("skipped", "cancelled", "failure"):
                runs.append(
                    (
                        f"{name}-selects-{lane}-{result}",
                        _selected(**{name: True}).with_result(lane, result),
                    )
                )
                runs.append(
                    (
                        f"dispatch-{name}-selects-{lane}-{result}",
                        _dispatch(_selected(**{name: True})).with_result(lane, result),
                    )
                )
    for job in AUTHORITY:
        runs.append((f"pull-request-{job}-skipped", EVERYTHING.with_result(job, "skipped")))
        runs.append((f"dispatch-{job}-skipped", DISPATCH.with_result(job, "skipped")))
    runs += [
        (
            "editor-output-undecided",
            replace(EVERYTHING, outputs={**EVERYTHING.outputs, "editor": ""}),
        ),
        ("unknown-event", replace(EVERYTHING, event="push")),
        ("dispatch-frontend-scope", replace(DISPATCH, scope="frontend")),
        ("dispatch-backend-scope", replace(DISPATCH, scope="backend")),
        ("dispatch-unknown-scope", replace(DISPATCH, scope="unknown")),
        (
            "database-selection-undecided",
            replace(EVERYTHING, outputs={**EVERYTHING.outputs, "database": ""}),
        ),
        # Deferral exists only for pull requests to dev; everything else runs them.
        (
            "database-deferred-in-merge-queue",
            replace(_database_deferred(EVERYTHING), event="merge_group"),
        ),
        ("database-deferred-on-dispatch", _dispatch(_database_deferred(EVERYTHING))),
        ("database-deferred-into-main", replace(_database_deferred(EVERYTHING), base_ref="main")),
        ("database-deferred-into-uat", replace(_database_deferred(EVERYTHING), base_ref="uat")),
    ]
    for shard in DATABASE_SHARDS:
        runs.append(
            (
                f"database-deferred-but-{shard}-failed",
                _database_deferred(EVERYTHING).with_result(shard, "failure"),
            )
        )
    affected = _affected_only(EVERYTHING)
    runs += [
        (
            "backend-tests-undecided",
            replace(EVERYTHING, outputs={**EVERYTHING.outputs, "backend_tests": ""}),
        ),
        ("affected-tests-in-merge-queue", replace(affected, event="merge_group")),
        ("affected-tests-on-dispatch", _dispatch(affected)),
        ("affected-tests-into-main", replace(affected, base_ref="main")),
        ("affected-tests-into-uat", replace(affected, base_ref="uat")),
        ("affected-tests-failed", affected.with_result("protocol-check", "failure")),
        ("affected-tests-skipped", affected.with_result("protocol-check", "skipped")),
        ("affected-database-skipped", affected.with_result(DATABASE_SHARDS[0], "skipped")),
        *(
            (f"all-tests-but-{shard}-skipped", EVERYTHING.with_result(shard, "skipped"))
            for shard in EXTRA_SHARDS
        ),
    ]
    for lane, job in DEFERRABLE_LANES.items():
        deferred = _lane_deferred(EVERYTHING, lane)
        runs += [
            (f"{lane}-undecided", replace(EVERYTHING, outputs={**EVERYTHING.outputs, lane: ""})),
            (f"{lane}-deferred-in-merge-queue", replace(deferred, event="merge_group")),
            (f"{lane}-deferred-on-dispatch", _dispatch(deferred)),
            (f"{lane}-deferred-into-main", replace(deferred, base_ref="main")),
            (f"{lane}-deferred-into-uat", replace(deferred, base_ref="uat")),
            (f"{lane}-deferred-but-failed", deferred.with_result(job, "failure")),
            (f"{lane}-skipped-without-deferral", EVERYTHING.with_result(job, "skipped")),
        ]
    return runs


def _passing_runs() -> list[tuple[str, Run]]:
    runs: list[tuple[str, Run]] = [
        (f"only-{name}-selected", _selected(**{name: True})) for name in LANES
    ]
    runs += [
        ("everything-selected", EVERYTHING),
        ("combined-merge-result", replace(DISPATCH, event="merge_group")),
        ("dev-freshness-passed", replace(EVERYTHING, base_ref="dev")),
        ("uat-freshness-passed", replace(EVERYTHING, base_ref="uat")),
        ("nothing-selected", _selected()),
        ("dispatch-auto", DISPATCH),
        ("dispatch-all", replace(DISPATCH, scope="all")),
        (
            "release-without-native-impact",
            replace(_dispatch(_selected(frontend=True, backend=True, document=True)), scope="all"),
        ),
        ("database-deferred-on-pr-to-dev", _database_deferred(EVERYTHING)),
        ("database-deferred-backend-only", _database_deferred(_selected(backend=True))),
        *(
            (f"{lane}-deferred-on-pr-to-dev", _lane_deferred(EVERYTHING, lane))
            for lane in DEFERRABLE_LANES
        ),
        ("affected-backend-tests", _affected_only(EVERYTHING)),
        ("affected-backend-tests-without-database", _database_deferred(_affected_only(EVERYTHING))),
        (
            "integration-deferred-frontend-only",
            _lane_deferred(_selected(frontend=True), "integration_lane"),
        ),
    ]
    return runs


@pytest.mark.parametrize("job", ["preflight-checks"])
def test_abandoned_prerequisite_stops_expensive_work_and_reports_infrastructure(tmp_path, job):
    run = _selected(frontend=True).with_result(job, "abandoned")
    steps = yaml.safe_load(WORKFLOW_PATH.read_text())["jobs"]["preflight-gate"]["steps"]
    result = _run_step(steps[0], run, tmp_path)
    assert result.returncode != 0
    assert "GitHub infrastructure interruption" in result.stdout
    passed, output = _verdict(run, tmp_path)
    assert not passed and "GitHub infrastructure interruption" in output


def test_changed_dependency_review_compares_all_pages_without_blocking_existing_debt(tmp_path):
    steps = yaml.safe_load(WORKFLOW_PATH.read_text())["jobs"]["preflight-gate"]["steps"]
    step = steps[1]
    assert step["name"] == "Review changed dependencies"
    assert not step.get("continue-on-error")
    for event in ("pull_request", "merge_group"):
        assert f"github.event_name == '{event}'" in step["if"]
    assert "needs['preflight-checks'].outputs.dependencies != 'false' ||" in step["if"]
    assert "github.event.pull_request.changed_files || 3000) >= 3000" in step["if"]
    assert step["env"]["DEPENDENCY_BASE"] == (
        "${{ needs['preflight-checks'].outputs.queue_base || github.event.pull_request.base.sha }}"
    )
    assert step["env"]["DEPENDENCY_HEAD"] == "${{ github.sha }}"
    gh = tmp_path / "gh"
    gh.write_text(
        '#!/bin/sh\nprintf "%s\\\\n" "$@" > calls\ncat response\nexit "$GH_STATUS"\n',
        encoding="utf-8",
    )
    gh.chmod(0o700)

    def review(pages, *, ok=False, status=0, base="a" * 40, head=HEAD_SHA):
        (tmp_path / "response").write_text(
            pages if isinstance(pages, str) else json.dumps(pages), encoding="utf-8"
        )
        (tmp_path / "calls").unlink(missing_ok=True)
        result = subprocess.run(  # noqa: S603 - actual workflow shell with offline gh fixture
            ["bash", "--noprofile", "--norc", "-eo", "pipefail", "-c", step["run"]],  # noqa: S607
            cwd=tmp_path,
            env={
                "PATH": f"{tmp_path}:/usr/bin:/bin",
                "RUNNER_TEMP": str(tmp_path),
                "GITHUB_STEP_SUMMARY": str(tmp_path / "summary"),
                "GITHUB_REPOSITORY": "fixture/repo",
                "DEPENDENCY_BASE": base,
                "DEPENDENCY_HEAD": head,
                "GH_TOKEN": "stub-token",
                "GH_STATUS": str(status),
            },
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        args = (tmp_path / "calls").read_text().splitlines()
        assert args[0] == "api" and {"--paginate", "--slurp"} <= set(args)
        endpoint = f"repos/fixture/repo/dependency-graph/compare/{base}...{head}"
        assert [a.split("?")[0] for a in args if "dependency-graph" in a] == [endpoint]
        assert (result.returncode == 0) == ok, (pages, status, result.stdout, result.stderr)

    added = {
        "change_type": "added",
        "ecosystem": "npm",
        "manifest": "hushh-webapp/package-lock.json",
        "name": "semver",
        "version": "7.8.5",
        "vulnerabilities": [{"advisory_ghsa_id": "GHSA-2345-6789-cfgh", "severity": "low"}],
    }
    removed = dict(added, change_type="removed", version="7.8.4")
    fixed = dict(added, version="7.8.6", vulnerabilities=[])
    critical = dict(added, vulnerabilities=[dict(added["vulnerabilities"][0], severity="critical")])
    review([[]], ok=True)
    review([[removed, fixed]], ok=True, base="b" * 40, head="c" * 40)
    review([[critical], [removed]], ok=True)
    review([[critical]])
    review([[fixed], [added]])
    for change in (
        {"manifest": "packages/hushh-mcp/package-lock.json"},
        {"ecosystem": "pip"},
        {"name": "other"},
        {"vulnerabilities": [{"advisory_ghsa_id": "GHSA-2345-6789-cfgj", "severity": "low"}]},
    ):
        review([[removed], [dict(added, **change)]])
    review([[removed, added, dict(added, version="7.8.3")]])
    review([[added, {k: v for k, v in removed.items() if k != "version"}]])
    review([[dict(fixed, version="")]])
    review([[fixed]], status=1)
    for missing in ("", "{", [], [None], [[dict(added, vulnerabilities=None)]]):
        review(missing)


def test_protocol_partitions_use_independent_database_jobs_without_omitting_a_phase() -> None:
    jobs = yaml.safe_load(WORKFLOW_PATH.read_text(encoding="utf-8"))["jobs"]
    phases = {"protocol-check": "parallel", "protocol-database-check": "database"}
    for name, phase in phases.items():
        job = jobs[name]
        assert job["needs"] == ["preflight-gate"]
        selected = [
            step for step in job["steps"] if "PROTOCOL_TEST_PARTITION" in step.get("env", {})
        ]
        assert len(selected) == 1
        assert selected[0]["env"]["PROTOCOL_TEST_PARTITION"] == phase
        assert "@127.0.0.1:5432/command_test" in selected[0]["env"]["ONE_COMMAND_TEST_DATABASE_URL"]
    assert jobs["protocol-check"]["services"] == jobs["protocol-database-check"]["services"]
    expected_runner = "${{ fromJSON(needs['preflight-gate'].outputs.linux_runner) }}"
    for name, index in (
        ("protocol-check", "1"),
        ("protocol-check-two", "2"),
        ("protocol-check-three", "3"),
    ):
        assert jobs[name]["env"]["CI_PROTOCOL_SHARD"] == index
        assert jobs[name]["services"] == jobs["protocol-check"]["services"]
        assert jobs[name]["runs-on"] == expected_runner
    protocol_step = jobs["protocol-check"]["steps"][-1]
    assert protocol_step["env"]["PROTOCOL_PARALLEL_SHARD_COUNT"] == "3"
    assert protocol_step["env"]["PROTOCOL_PARALLEL_SHARD_INDEX"] == "${{ env.CI_PROTOCOL_SHARD }}"

    for name, index in (
        ("protocol-database-check", "1"),
        ("protocol-database-check-two", "2"),
        ("protocol-database-check-three", "3"),
        ("protocol-database-check-four", "4"),
        ("protocol-database-check-five", "5"),
        ("protocol-database-check-six", "6"),
        ("protocol-database-check-seven", "7"),
        ("protocol-database-check-eight", "8"),
    ):
        assert jobs[name]["env"]["CI_DATABASE_SHARD"] == index
        assert jobs[name]["services"] == jobs["protocol-check"]["services"]
        assert jobs[name]["runs-on"] == expected_runner

    database = jobs["protocol-database-check"]["steps"][-1]
    assert database["working-directory"] == "consent-protocol"
    assert database["run"] == "bash scripts/run-test-ci.sh"
    assert database["env"]["PROTOCOL_DATABASE_SHARD_COUNT"] == "8"
    assert database["env"]["PROTOCOL_DATABASE_SHARD_INDEX"] == "${{ env.CI_DATABASE_SHARD }}"


def test_the_gate_always_runs_and_waits_for_every_lane() -> None:
    gate = _gate()
    # `!cancelled()` would leave the check skipped on a cancelled run, and
    # GitHub reads a skipped required check as a pass.
    assert gate["if"] == "always()"
    assert set(gate["needs"]) == set(ALL_JOBS)


@pytest.mark.parametrize(
    ("name", "run"), _failing_runs(), ids=[name for name, _ in _failing_runs()]
)
def test_the_gate_fails_closed(name: str, run: Run, tmp_path: Path) -> None:
    passed, output = _verdict(run, tmp_path)
    assert not passed, f"{name}: CI Status Gate passed a run it cannot vouch for:\n{output}"


@pytest.mark.parametrize(
    ("name", "run"), _passing_runs(), ids=[name for name, _ in _passing_runs()]
)
def test_negative_control_a_green_run_passes(name: str, run: Run, tmp_path: Path) -> None:
    passed, output = _verdict(run, tmp_path)
    assert passed, (
        f"{name}: CI Status Gate failed a green run, so the failures above prove nothing:\n{output}"
    )


def test_recovery_gate_uses_its_own_input_and_requires_the_historical_partition(
    tmp_path, monkeypatch
):
    # In the failed qualification, Governance's real recovery context leaked
    # into its simulated ordinary runs, making their green controls fail.
    monkeypatch.setenv("PRODUCTION_RECOVERY_SHA", "a" * 40)
    ordinary = replace(
        _dispatch(_selected(frontend=True, backend=True, document=True)), scope="all"
    )
    passed, output = _verdict(ordinary, tmp_path)
    assert passed, output

    recovery = replace(ordinary, inputs={"production_recovery_sha": HEAD_SHA})
    for extra_shard in (
        "protocol-check-two",
        "protocol-check-three",
        "protocol-database-check-two",
        "protocol-database-check-three",
        "protocol-database-check-four",
        "protocol-database-check-five",
        "protocol-database-check-six",
        "protocol-database-check-seven",
        "protocol-database-check-eight",
    ):
        recovery = recovery.with_result(extra_shard, "skipped")
    passed, output = _verdict(recovery, tmp_path)
    assert passed, output
    assert not _verdict(recovery.with_result("protocol-database-check", "skipped"), tmp_path)[0]
    assert not _verdict(replace(recovery, scope="auto"), tmp_path)[0]


@pytest.mark.parametrize("override", ["uat_base_sha", "uat_candidate_sha", "uat_candidate_tree"])
def test_sandbox_branch_gate_rejects_overrides_to_its_actual_source(tmp_path: Path, override: str):
    sandbox = replace(DISPATCH, ref="refs/heads/New_memory_architecutre")
    assert _verdict(sandbox, tmp_path)[0]

    passed, output = _verdict(replace(sandbox, inputs={override: HEAD_SHA}), tmp_path)
    assert not passed
    assert "without UAT source overrides" in output


def test_summary_reports_selected_unselected_blocked_and_first_failure(
    tmp_path: Path,
) -> None:
    run = _selected(frontend=True).with_result("web-targeted-check", "skipped")
    passed, output = _verdict(run, tmp_path)
    assert not passed
    assert "| Frontend | selected |" in output
    assert "| Backend | unselected |" in output
    assert "| Auth-health focus | unselected |" in output
    assert "First failure: **Web Targeted (skipped)**." in output

    blocked = replace(_selected(), outputs={**_selected().outputs, "editor": ""})
    passed, output = _verdict(blocked, tmp_path)
    assert not passed
    assert "Path selection editor" in output

    for scope, expected in (
        ("frontend", "diagnostic-only dispatch scope 'frontend'"),
        ("unknown", "unknown dispatch scope 'unknown'"),
    ):
        dispatch = replace(_dispatch(_selected(frontend=True)), scope=scope)
        passed, output = _verdict(dispatch, tmp_path)
        assert not passed
        assert f"First failure: **{expected}**." in output
        assert "none; all required checks passed" not in output


def test_retry_preserves_job_outcomes_without_a_standalone_worker(tmp_path: Path) -> None:
    assert all("github_security_receipt.py" not in step.get("run", "") for step in _gate()["steps"])
    retry = replace(EVERYTHING, attempt=2)
    passed, output = _verdict(retry, tmp_path)
    assert passed, output
    passed, _ = _verdict(retry.with_result("protocol-check", "cancelled"), tmp_path)
    assert not passed


def test_manual_branch_verdict_cannot_satisfy_pr_protection() -> None:
    # This is a branch-protection identity boundary, not an outcome shortcut.
    # The guarded branch names are deliberately absent from the dispatch name.
    assert _gate()["name"] == (
        "${{ github.event_name == 'merge_group' && 'Combined Result Gate' || github.event_name == 'workflow_dispatch' && 'Branch Validation Gate' || (github.event.pull_request.draft && 'Draft Safety Gate' || 'CI Status Gate') }}"
    )


@pytest.mark.parametrize(
    "fault",
    [None, "pending", "cancelled", "head", "missing", "neutral", "newer_failure", "run_attempt"],
)
def test_operator_preflight_refuses_unproven_exact_head(fault):
    import copy
    import importlib.util

    path = ROOT / ".agents/skills/repo-operations/scripts/ci_preflight.py"
    spec = importlib.util.spec_from_file_location("operator_ci_monitor", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    check = {
        "name": "CI Status Gate",
        "workflowName": "PR Validation",
        "status": "COMPLETED",
        "conclusion": "SUCCESS",
        "startedAt": "2026-10-23T01:00:00Z",
        "detailsUrl": "https://github.com/hushh-labs/hushh-research/actions/runs/100/job/200",
    }
    pr = {
        "headRefOid": HEAD_SHA,
        "state": "OPEN",
        "isDraft": False,
        "mergeable": "MERGEABLE",
        "statusCheckRollup": [check],
    }
    run = {
        "headSha": HEAD_SHA,
        "name": "PR Validation",
        "status": "completed",
        "conclusion": "success",
        "databaseId": 100,
    }
    if fault == "pending":
        check["status"] = "IN_PROGRESS"
    elif fault == "cancelled":
        check["conclusion"] = "CANCELLED"
    elif fault == "head":
        pr["headRefOid"] = "f" * 40
    elif fault == "missing":
        pr["statusCheckRollup"] = []
    elif fault == "neutral":
        check["conclusion"] = "NEUTRAL"
    elif fault == "newer_failure":
        failed = copy.deepcopy(check)
        failed.update(startedAt="2026-10-23T02:00:00Z", conclusion="FAILURE")
        pr["statusCheckRollup"].append(failed)
    elif fault == "run_attempt":
        run["conclusion"] = "failure"
    if fault is None:
        module.require_successful_head(
            pr, expected_sha=HEAD_SHA, required_contexts={"CI Status Gate"}, run=run
        )
    else:
        with pytest.raises(RuntimeError):
            module.require_successful_head(
                pr, expected_sha=HEAD_SHA, required_contexts={"CI Status Gate"}, run=run
            )


@pytest.mark.parametrize("fault", [None, "old_attempt", "changed_attempt", "wrong_workflow"])
def test_operator_preflight_binds_gate_to_current_canonical_attempt(monkeypatch, fault):
    import copy
    import importlib

    monkeypatch.syspath_prepend(str(ROOT / ".agents/skills/repo-operations/scripts"))
    module = importlib.import_module("ci_preflight")
    prefix = "repos/hushh-labs/hushh-research"
    pr = {
        "number": 1,
        "baseRefName": "main",
        "headRefOid": HEAD_SHA,
        "state": "OPEN",
        "isDraft": False,
        "mergeable": "MERGEABLE",
        "statusCheckRollup": [
            {
                "name": "CI Status Gate",
                "workflowName": "PR Validation",
                "status": "COMPLETED",
                "conclusion": "SUCCESS",
                "startedAt": "2026-10-23T01:00:00Z",
                "detailsUrl": "https://github.com/hushh-labs/hushh-research/actions/runs/100/job/200",
            }
        ],
    }
    source = {
        "id": 100,
        "run_attempt": 2,
        "head_sha": HEAD_SHA,
        "workflow_id": 10,
        "repository": {"id": 1, "full_name": "hushh-labs/hushh-research"},
        "path": ".github/workflows/ci.yml",
        "event": "pull_request",
        "status": "completed",
        "conclusion": "success",
    }
    job = {
        "id": 200,
        "run_id": 100,
        "head_sha": HEAD_SHA,
        "name": "CI Status Gate",
        "status": "completed",
        "conclusion": "success",
    }
    source_reads = 0

    def gh_json(args):
        nonlocal source_reads
        if args[:2] == ["run", "view"]:
            return {
                "databaseId": 100,
                "headSha": HEAD_SHA,
                "name": "PR Validation",
                "status": "completed",
                "conclusion": "success",
                "attempt": 2,
            }
        path = args[1]
        if path.endswith("/protection"):
            return {"required_status_checks": {"contexts": [], "checks": []}}
        if "/rules/branches/" in path:
            # The emergency override keeps this check in a ruleset only.
            return [
                {"type": "merge_queue", "parameters": {}},
                {
                    "type": "required_status_checks",
                    "parameters": {"required_status_checks": [{"context": "CI Status Gate"}]},
                },
            ]
        if path == prefix:
            return source["repository"]
        if path.endswith("/workflows/ci.yml"):
            return {"id": 10, "path": ".github/workflows/ci.yml"}
        if path.endswith("/runs/100"):
            source_reads += 1
            observed = copy.deepcopy(source)
            if fault == "wrong_workflow":
                observed["path"] = ".github/workflows/untrusted.yml"
            if fault == "changed_attempt" and source_reads > 1:
                observed["run_attempt"] = 3
                observed["status"] = "in_progress"
            return observed
        if path.endswith("/attempts/2/jobs?per_page=100"):
            return (
                {"total_count": 0, "jobs": []}
                if fault == "old_attempt"
                else {"total_count": 1, "jobs": [job]}
            )
        if path.endswith("/jobs/200"):
            return job
        raise AssertionError(f"Unexpected authority read: {path}")

    def run():
        return module.preflight(1, None, HEAD_SHA, resolve_pr=lambda *_: pr, gh_json=gh_json)

    if fault:
        with pytest.raises((RuntimeError, ValueError)):
            run()
    else:
        assert run()["attempt"] == 2


def test_deferred_database_contracts_say_the_merge_queue_runs_them(tmp_path: Path) -> None:
    passed, output = _verdict(_database_deferred(EVERYTHING), tmp_path)
    assert passed, output
    assert "They run in the merge queue" in output
    assert (
        "| Database contracts | deferred to the merge queue | no database input changed |" in output
    )
    # Negative control: a selected database lane prints no deferral.
    passed, output = _verdict(replace(EVERYTHING, base_ref="dev"), tmp_path)
    assert passed, output
    assert "deferred to the merge queue" not in output


def test_database_shards_defer_only_on_explicit_false_selection() -> None:
    jobs = yaml.safe_load(WORKFLOW_PATH.read_text(encoding="utf-8"))["jobs"]
    for shard in DATABASE_SHARDS:
        assert "needs['preflight-gate'].outputs.database != 'false'" in jobs[shard]["if"]
    for other in (
        "protocol-check",
        "protocol-check-two",
        "protocol-check-three",
        "mcp-package-check",
        "integration-check",
    ):
        assert "outputs.database" not in jobs[other]["if"]
    for shard in EXTRA_SHARDS:
        assert "outputs.backend_tests != 'affected'" in jobs[shard]["if"]
    for first in ("protocol-check", DATABASE_SHARDS[0]):
        assert "backend_tests" not in jobs[first]["if"]
    selector = next(
        step for step in jobs["preflight-checks"]["steps"] if step.get("id") == "backend-tests"
    )
    assert "github.event_name == 'pull_request' && github.base_ref == 'dev'" in selector["if"]
    # A protected pull request takes the owner route and runs every backend test.
    assert "steps.owner-route.outputs.owner_route == 'false'" in selector["if"]
    assert jobs["preflight-checks"]["outputs"]["backend_tests"] == (
        "${{ steps.backend-tests.outputs.backend_tests || 'all' }}"
    )
    assert (
        jobs["preflight-gate"]["outputs"]["database"]
        == "${{ needs['preflight-checks'].outputs.database }}"
    )
    # Outside a pull request, on the owner route, or when the selector did not
    # answer, the lane runs.
    assert jobs["preflight-checks"]["outputs"]["database"] == (
        "${{ github.event_name == 'pull_request' && steps.owner-route.outputs.owner_route == 'false' && "
        "(steps.backend-tests.outputs.database || steps.database.outputs.database) || 'true' }}"
    )
    record = next(
        step
        for step in jobs["ci-status"]["steps"]
        if step.get("name") == "Record tested merge inputs"
    )
    expression = record["env"]["QUEUE_LANES_DEFERRED"]
    assert expression.startswith("${{") and expression.endswith("}}")

    def deferred(base_ref: str = "uat", **outputs: str) -> str:
        text = re.sub(
            r"needs\['preflight-gate'\]\.outputs\.(\w+)",
            lambda match: repr(outputs.get(match.group(1), "")),
            expression[3:-2].replace("github.base_ref", repr(base_ref)),
        )
        text = " ".join(text.split()).replace("&&", "and").replace("||", "or")
        return eval(text, {"__builtins__": {}})  # noqa: S307 - the workflow's own expression

    ran = {
        "database": "true",
        "backend_tests": "all",
        "mcp_lane": "true",
        "integration_lane": "true",
    }
    both = {"frontend": "true", "backend": "true", "document": "false", **ran}
    web = {**both, "backend": "false"}
    docs = {**web, "frontend": "false"}
    # Complete: every selected lane ran, or nothing selected it.
    assert deferred(**both) == "false"
    assert deferred(**{**web, "database": "false", "mcp_lane": "false"}) == "false"
    assert deferred(**{**docs, **dict.fromkeys(ran, "false")}) == "false"
    # Incomplete or unknown: never queue proof.
    for lane in ran:
        for value in ("false", ""):
            assert deferred(**{**both, lane: value}) == "true", (lane, value)
    assert deferred(**{**web, "integration_lane": "false"}) == "true"
    assert deferred() == "true"
    # Frontend unit tests are narrowed on every pull request to dev.
    assert deferred("dev", **both) == "true"
    assert deferred("dev", **{**both, "frontend": ""}) == "true"
    assert deferred("dev", **{**both, "frontend": "false"}) == "false"


# iOS stays on GitHub in every mode: the macOS build and the Linux web export
# it consumes as an artifact are never Cloud Build lanes.
GITHUB_ONLY_LANES = frozenset({"ios-native-check", "ios-web-export"})
CLOUD_BUILD_LANES = tuple(
    dict.fromkeys(
        (
            "repo-governance",
            *(lane for lanes in LANES.values() for lane in lanes if lane not in GITHUB_ONLY_LANES),
        )
    )
)


def _on_cloud_build(run: Run, verdict: str = "success", lanes_job: str = "success") -> Run:
    """The same run with its Linux lanes on Cloud Build: the GitHub jobs are skipped."""
    lanes = {lane for lane in CLOUD_BUILD_LANES if run.results.get(lane) == "success"}
    return replace(
        run,
        outputs={**run.outputs, "compute": "cloudbuild"},
        results={
            **run.results,
            "cloudbuild-lanes": lanes_job,
            **{lane: "skipped" for lane in lanes},
        },
        cloudbuild_outputs={lane: verdict for lane in lanes},
    )


def test_cloud_build_verdicts_stand_in_for_skipped_github_lanes(tmp_path):
    passed, output = _verdict(_on_cloud_build(EVERYTHING), tmp_path)
    assert passed, output
    assert "repo-governance=success" in output
    assert "web-core-check=success" in output


@pytest.mark.parametrize("lanes_job", ["failure", "cancelled", "skipped"])
def test_cloud_build_mode_fails_closed_when_cloud_build_lanes_did_not_succeed(tmp_path, lanes_job):
    passed, output = _verdict(_on_cloud_build(EVERYTHING, lanes_job=lanes_job), tmp_path)
    assert not passed, output
    assert f"Cloud Build Lanes reported {lanes_job}" in output


@pytest.mark.parametrize("failed_lane", ["repo-governance", "protocol-check"])
def test_a_failed_cloud_build_lane_fails_the_gate_although_its_github_job_skipped(
    tmp_path, failed_lane
):
    run = _on_cloud_build(EVERYTHING)
    run = replace(run, cloudbuild_outputs={**run.cloudbuild_outputs, failed_lane: "failure"})
    passed, output = _verdict(run, tmp_path)
    assert not passed, output
    assert f"{failed_lane}=failure" in output


def test_github_mode_ignores_cloud_build_outputs(tmp_path):
    """Without the switch, a stray Cloud Build verdict cannot turn a failed GitHub lane green."""
    run = EVERYTHING.with_result("protocol-check", "failure")
    run = replace(run, cloudbuild_outputs={"protocol-check": "success"})
    passed, output = _verdict(run, tmp_path)
    assert not passed, output
