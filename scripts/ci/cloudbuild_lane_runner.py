#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Run one ``ci.yml`` Linux job inside a Cloud Build build, the way GitHub would.

The job definition (env, steps, services, timeouts) is read from
``.github/workflows/ci.yml`` at the tested SHA and evaluated with the same
expression rules GitHub uses (``gha_workflow``). Nothing about a lane is
restated here, so a lane cannot drift from its GitHub twin; only the place the
compute runs changes. Each ``uses:`` action has an explicit equivalent below;
an action without one fails the lane (fail closed) instead of being skipped.

Commands (see deploy/ci.cloudbuild.yaml):
  services  root: start the job's service containers and local port forwards
  run       runner user: execute the job steps, write the result JSON
  verdict   upload the result JSON and exit with the lane's result
  forward   internal: TCP forwarder 127.0.0.1:<port> -> <service>:<port>
"""

# Commands and URLs below are fixed CI tool invocations and https endpoints.
# ruff: noqa: S603, S310
from __future__ import annotations

import argparse
import base64
import glob
import http.client
import json
import os
import re
import shlex
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import urllib.request
import zlib
from pathlib import Path
from typing import Any, Mapping

sys.path.insert(0, str(Path(__file__).resolve().parent))
import cloudbuild_cache as cache  # noqa: E402
import gha_workflow as gha  # noqa: E402

WORKSPACE = Path(os.environ.get("HUSSH_CI_WORKSPACE", "/workspace/repo"))
WORKFLOW = Path(".github/workflows/ci.yml")
HOME = Path(os.environ.get("HUSSH_CI_HOME", "/home/runner"))
TOOLS = HOME / "hostedtoolcache"
ARTIFACTS = Path(os.environ.get("HUSSH_CI_ARTIFACTS", "/workspace/artifacts"))
DOCKER_SOCKET = "/var/run/docker.sock"
CLOUDBUILD_NETWORK = "cloudbuild"
RUNNER_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
GZIP_MAGIC = b"\x1f\x8b"
MAX_FACTS_BYTES = 1_000_000
CACHE_ACTIONS = {"actions/cache", "actions/cache/restore", "actions/cache/save"}


class LaneError(RuntimeError):
    """A job construct the mirror cannot reproduce faithfully."""


def decode_facts(blob: str) -> dict[str, Any]:
    """Facts from base64 JSON, or base64 gzip JSON when the submitter had to shrink them."""
    data = base64.b64decode(blob, validate=True)
    if data.startswith(GZIP_MAGIC):
        # Bounded: reuse checks also read facts from builds nobody has vetted yet.
        stream = zlib.decompressobj(wbits=31)
        try:
            data = stream.decompress(data, MAX_FACTS_BYTES)
        except zlib.error as error:
            raise ValueError("lane facts are not valid gzip") from error
        if not stream.eof or stream.unused_data:
            raise ValueError("lane facts are truncated or too large")
    facts = json.loads(data.decode())
    if not isinstance(facts, dict):
        raise ValueError("lane facts are not an object")
    return facts


def facts_from(args: argparse.Namespace) -> dict[str, Any]:
    if args.facts_file:
        return decode_facts(Path(args.facts_file).read_text(encoding="ascii"))
    return decode_facts(args.facts_b64)


def load_job(facts: Mapping[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
    workflow = gha.load_yaml(WORKSPACE / WORKFLOW)
    return workflow, workflow["jobs"][facts["job"]]


# ---------------------------------------------------------------------------
# GitHub context reproduced from the event facts
# ---------------------------------------------------------------------------
def event_payload(facts: Mapping[str, Any]) -> dict[str, Any]:
    repo = {"full_name": facts["repository"], "default_branch": "main"}
    if facts["event"] == "pull_request":
        return {
            "number": int(facts["pr"] or 0),
            "repository": repo,
            "pull_request": {
                "number": int(facts["pr"] or 0),
                "draft": False,
                "head": {"sha": facts["pr_head_sha"], "repo": repo},
                "base": {"sha": facts["base_sha"], "ref": facts["base_ref"]},
            },
        }
    return {
        "repository": repo,
        "merge_group": {
            "base_sha": facts["base_sha"],
            "head_sha": facts["sha"],
            "base_ref": f"refs/heads/{facts['base_ref']}",
        },
    }


def github_context(facts: Mapping[str, Any], event_path: Path) -> dict[str, Any]:
    pull = facts["event"] == "pull_request"
    return {
        "event_name": facts["event"],
        "event": event_payload(facts),
        "sha": facts["sha"],
        "ref": (
            f"refs/pull/{facts['pr']}/merge"
            if pull
            else f"refs/heads/gh-readonly-queue/{facts['base_ref']}"
        ),
        "base_ref": facts["base_ref"] if pull else "",
        "head_ref": "",
        "repository": facts["repository"],
        "repository_owner": facts["repository"].split("/")[0],
        "workflow": "PR Validation",
        "job": facts["job"],
        "run_id": facts.get("run_id", ""),
        "run_attempt": facts.get("run_attempt", "") or "1",
        "server_url": "https://github.com",
        "api_url": "https://api.github.com",
        "workspace": str(WORKSPACE),
        "token": "",
        "event_path": str(event_path),
        "action_path": "",
    }


def default_env(gh: Mapping[str, Any], temp: Path) -> dict[str, str]:
    return {
        "PATH": RUNNER_PATH,
        "HOME": str(HOME),
        "USER": "runner",
        "LANG": "C.UTF-8",
        "CI": "true",
        "GITHUB_ACTIONS": "true",
        "RUNNER_OS": "Linux",
        "RUNNER_ARCH": "X64",
        "RUNNER_TEMP": str(temp),
        "RUNNER_TOOL_CACHE": str(TOOLS),
        "ImageOS": "ubuntu24",
        "GITHUB_WORKSPACE": str(WORKSPACE),
        "GITHUB_SHA": gh["sha"],
        "GITHUB_REF": gh["ref"],
        "GITHUB_BASE_REF": gh["base_ref"],
        "CI_GOVERNANCE_BASE_REF": str(
            (gh["event"].get("merge_group") or {}).get("base_ref") or gh["base_ref"]
        ),
        "GITHUB_HEAD_REF": gh["head_ref"],
        "GITHUB_EVENT_NAME": gh["event_name"],
        "GITHUB_EVENT_PATH": gh["event_path"],
        "GITHUB_REPOSITORY": gh["repository"],
        "GITHUB_REPOSITORY_OWNER": gh["repository_owner"],
        "GITHUB_RUN_ID": gh["run_id"],
        "GITHUB_RUN_ATTEMPT": gh["run_attempt"],
        "GITHUB_JOB": gh["job"],
        "GITHUB_WORKFLOW": gh["workflow"],
        "GITHUB_SERVER_URL": gh["server_url"],
        "GITHUB_API_URL": gh["api_url"],
        "HUSSH_CI_COMPUTE": "cloudbuild",
    }


# ---------------------------------------------------------------------------
# Workflow command files ($GITHUB_ENV, $GITHUB_OUTPUT, $GITHUB_PATH)
# ---------------------------------------------------------------------------
def parse_command_file(path: Path) -> dict[str, str]:
    values: dict[str, str] = {}
    if not path.exists():
        return values
    lines = path.read_text(encoding="utf-8").splitlines()
    index = 0
    while index < len(lines):
        line = lines[index]
        index += 1
        if "<<" in line and ("=" not in line or line.index("<<") < line.index("=")):
            name, delimiter = line.split("<<", 1)
            body = []
            while index < len(lines) and lines[index] != delimiter:
                body.append(lines[index])
                index += 1
            index += 1
            values[name] = "\n".join(body)
        elif "=" in line:
            name, value = line.split("=", 1)
            values[name] = value
    return values


# ---------------------------------------------------------------------------
# Toolchain equivalents of the setup actions
# ---------------------------------------------------------------------------
def _download(url: str, target: Path) -> Path:
    target.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(
        ["curl", "-fsSL", "--retry", "5", "--retry-all-errors", "-o", str(target), url], check=True
    )
    return target


def resolve_node(spec: str) -> str:
    """setup-node semantics: an exact version, or the newest release of a major/minor."""
    spec = spec.strip().lstrip("v")
    if re.fullmatch(r"\d+\.\d+\.\d+", spec):
        return spec
    with urllib.request.urlopen("https://nodejs.org/dist/index.json", timeout=60) as response:
        releases = json.loads(response.read())
    prefix = spec + "."
    for release in releases:  # newest first
        version = release["version"].lstrip("v")
        if version.startswith(prefix):
            return version
    raise LaneError(f"No Node release matches {spec}")


def install_node(spec: str) -> Path:
    version = resolve_node(spec)
    root = TOOLS / "node" / version / "x64"
    if not (root / "bin" / "node").exists():
        archive = _download(
            f"https://nodejs.org/dist/v{version}/node-v{version}-linux-x64.tar.xz",
            TOOLS / f"node-{version}.tar.xz",
        )
        root.mkdir(parents=True, exist_ok=True)
        subprocess.run(
            ["tar", "-xJf", str(archive), "-C", str(root), "--strip-components=1"], check=True
        )
    return root / "bin"


def install_integration_postgres() -> Path:
    """Match ubuntu-24.04's local server tools for the disposable deletion fixtures."""
    bindir = Path("/usr/lib/postgresql/16/bin")
    # The fixtures resolve pg_config separately and own initdb/pg_ctl. Do not
    # substitute the shared command-postgres URL for their isolated clusters.
    tools = ("pg_config", "initdb", "pg_ctl")
    pgvector_control = Path("/usr/share/postgresql/16/extension/vector.control")
    if pgvector_control.is_file() and all(shutil.which(tool, path=str(bindir)) for tool in tools):
        return bindir

    apt = [
        "/usr/bin/sudo", "-n", "env", "DEBIAN_FRONTEND=noninteractive", "apt-get", "-qq",
        "-o", "Acquire::ForceIPv4=true",
        "-o", "Acquire::http::Timeout=20",
        "-o", "Acquire::https::Timeout=20",
        "-o", "Acquire::Retries=4",
    ]
    packages = ["postgresql-16", "libpq-dev", "postgresql-16-pgvector=0.6.0-1"]
    for stage, timeout, args in (
        ("update", 180, []),
        ("install", 240, ["-y", "--no-install-recommends", *packages]),
    ):
        try:
            subprocess.run(
                [*apt, stage, *args], check=True, timeout=timeout, stderr=subprocess.DEVNULL
            )
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired, OSError) as error:
            if isinstance(error, subprocess.TimeoutExpired):
                reason = f"timed out after {timeout}s"
            elif isinstance(error, subprocess.CalledProcessError):
                reason = f"exit code {error.returncode}"
            else:
                reason = f"OS error {error.errno}"
            print(f"apt-get {stage}: {reason}", file=sys.stderr, flush=True)
            raise LaneError("Could not install integration PostgreSQL prerequisites") from error
    for tool in tools:
        if not shutil.which(tool, path=f"{bindir}:{RUNNER_PATH}"):
            raise LaneError(f"Missing integration PostgreSQL tool: {tool}")
    return bindir


def install_uv(version: str, target: Path) -> Path:
    if not (target / "uv").exists():
        archive = _download(
            f"https://github.com/astral-sh/uv/releases/download/{version}/"
            "uv-x86_64-unknown-linux-gnu.tar.gz",
            TOOLS / f"uv-{version}.tar.gz",
        )
        target.mkdir(parents=True, exist_ok=True)
        subprocess.run(
            ["tar", "-xzf", str(archive), "-C", str(target), "--strip-components=1"], check=True
        )
    return target


def install_python(spec: str, bootstrap_uv: str) -> Path:
    uv = install_uv(bootstrap_uv, TOOLS / "uv-bootstrap") / "uv"
    env = dict(os.environ, UV_PYTHON_INSTALL_DIR=str(TOOLS / "python"))
    subprocess.run([str(uv), "python", "install", spec], check=True, env=env)
    interpreter = subprocess.run(
        [str(uv), "python", "find", "--managed-python", spec],
        check=True,
        env=env,
        capture_output=True,
        text=True,
    ).stdout.strip()
    shim = TOOLS / "python-shim" / spec
    shim.mkdir(parents=True, exist_ok=True)
    for name in ("python", "python3", f"python{spec}"):
        link = shim / name
        if link.exists() or link.is_symlink():
            link.unlink()
        link.symlink_to(interpreter)
    for name in ("pip", "pip3"):
        (shim / name).write_text(f'#!/bin/sh\nexec "{interpreter}" -m pip "$@"\n')
        (shim / name).chmod(0o755)
    return shim


def install_temurin(version: str) -> Path:
    root = TOOLS / "Java_Temurin-Hotspot_jdk" / version / "x64"
    if not (root / "bin" / "java").exists():
        archive = _download(
            f"https://api.adoptium.net/v3/binary/latest/{version}/ga/linux/x64/"
            "jdk/hotspot/normal/eclipse",
            TOOLS / f"temurin-{version}.tar.gz",
        )
        root.mkdir(parents=True, exist_ok=True)
        subprocess.run(
            ["tar", "-xzf", str(archive), "-C", str(root), "--strip-components=1"], check=True
        )
    return root


def install_android(
    cmdline_version: str, packages: str, env: dict[str, str]
) -> tuple[Path, list[Path]]:
    sdk = HOME / "android-sdk"
    tools = sdk / "cmdline-tools" / "latest"
    if not (tools / "bin" / "sdkmanager").exists():
        archive = _download(
            "https://dl.google.com/android/repository/commandlinetools-linux-"
            f"{cmdline_version}_latest.zip",
            TOOLS / "android-cmdline-tools.zip",
        )
        staging = Path(tempfile.mkdtemp(dir=TOOLS))
        subprocess.run(["unzip", "-q", str(archive), "-d", str(staging)], check=True)
        tools.parent.mkdir(parents=True, exist_ok=True)
        shutil.move(str(staging / "cmdline-tools"), str(tools))
    sdkmanager = str(tools / "bin" / "sdkmanager")
    subprocess.run(
        [sdkmanager, "--licenses"],
        input="y\n" * 100,
        text=True,
        stdout=subprocess.DEVNULL,
        check=False,
        env=env,
    )
    if packages.strip():
        subprocess.run([sdkmanager, *packages.split()], check=True, env=env)
    return sdk, [tools / "bin", sdk / "platform-tools"]


CACHE_RESTORE_PATHS = {
    "hushh-webapp/.next/cache": "next",
    "consent-protocol/.mypy_cache": "mypy",
}


def _host_memory_gib() -> float | None:
    try:
        if hasattr(os, "sysconf"):
            pages = os.sysconf("SC_PHYS_PAGES")
            page_size = os.sysconf("SC_PAGE_SIZE")
            if pages > 0 and page_size > 0:
                return (pages * page_size) / float(1024**3)
    except (OSError, ValueError, AttributeError):
        pass
    try:
        for line in Path("/proc/meminfo").read_text(encoding="utf-8").splitlines():
            if line.startswith("MemTotal:"):
                kb = int(line.split()[1])
                if kb > 0:
                    return kb / float(1024**2)
    except (OSError, ValueError, IndexError):
        pass
    return None


# ---------------------------------------------------------------------------
# Job execution
# ---------------------------------------------------------------------------
class JobRunner:
    def __init__(
        self,
        facts: Mapping[str, Any],
        workflow: Mapping[str, Any],
        job: Mapping[str, Any],
        policy: Mapping[str, Any],
    ) -> None:
        self.facts = facts
        self.job = job
        self.policy = policy
        self.cache = cache.Cache(policy, WORKSPACE, HOME)
        self.temp = HOME / "work" / "_temp"
        self.temp.mkdir(parents=True, exist_ok=True)
        event_path = self.temp / "_github_workflow" / "event.json"
        event_path.parent.mkdir(parents=True, exist_ok=True)
        event_path.write_text(json.dumps(event_payload(facts)), encoding="utf-8")
        self.github = github_context(facts, event_path)
        self.base_env = default_env(self.github, self.temp)
        self.path_prefix: list[str] = []
        self.exported: dict[str, str] = {}
        self.failed = False
        self.steps_ctx: dict[str, Any] = {}
        self.records: list[dict[str, Any]] = []
        needs = {
            name: {"result": "success", "outputs": dict(facts["needs"].get(name, {}))}
            for name in _as_list(job.get("needs"))
        }
        self.ctx: dict[str, Any] = {
            "github": self.github,
            "inputs": {},
            "vars": {},
            "secrets": {},
            "needs": needs,
            "matrix": {"shard": facts["shard"]} if facts.get("shard") else {},
            "strategy": {},
            "job": {},
            "steps": self.steps_ctx,
            "runner": {
                "os": "Linux",
                "arch": "X64",
                "temp": str(self.temp),
                "tool_cache": str(TOOLS),
            },
            "env": {},
        }
        workflow_env = self._render_env(workflow.get("env") or {}, {})
        self.job_env = self._render_env(job.get("env") or {}, workflow_env)

    # -- helpers ---------------------------------------------------------
    def _status(self) -> dict[str, Any]:
        return {
            "success": lambda: not self.failed,
            "failure": lambda: self.failed,
            "always": lambda: True,
            "cancelled": lambda: False,
        }

    def _render_env(
        self,
        block: Mapping[str, Any],
        inherited: Mapping[str, str],
        ctx: Mapping[str, Any] | None = None,
    ) -> dict[str, str]:
        env = dict(inherited)
        context = dict(ctx or self.ctx)
        for name, value in block.items():
            context["env"] = env
            env[str(name)] = gha.render(value, context, status=self._status())
        return env

    def _process_env(self, step_env: Mapping[str, str]) -> dict[str, str]:
        env = dict(self.base_env)
        env.update(self.job_env)
        env.update(self.exported)
        env.update(step_env)
        env["PATH"] = ":".join([*self.path_prefix, env.get("PATH", RUNNER_PATH)])
        ram_gib = _host_memory_gib()
        low_ram = ram_gib is not None and ram_gib <= 10.0
        if low_ram:
            # Guard 8 GiB workers (such as Global E2_HIGHCPU_8) from OOM kills.
            env.setdefault("NODE_OPTIONS", "--max-old-space-size=4096")
            env.setdefault("HUSHH_WEB_TEST_MAX_WORKERS", "2")
            env.setdefault("WEB_CORE_ESLINT_CONCURRENCY", "2")
        # Leave headroom for Postgres and lease renewals while scaling cleanly
        # across 4-vCPU, 8 GiB, and 16-vCPU workers. xdist reads this only for -n auto.
        if (
            self.job_env.get("CI_PROTOCOL_SHARD")
            and env.get("PROTOCOL_TEST_PARTITION") == "parallel"
        ):
            cpus = os.cpu_count() or 0
            if low_ram or cpus == 4:
                if env.get("PYTEST_XDIST_AUTO_NUM_WORKERS") not in {"0", "1", "2"}:
                    env["PYTEST_XDIST_AUTO_NUM_WORKERS"] = "3"
            elif cpus >= 16 and not env.get("PYTEST_XDIST_AUTO_NUM_WORKERS"):
                env["PYTEST_XDIST_AUTO_NUM_WORKERS"] = "12"
        return env

    def _prepend_path(self, path: Path) -> None:
        self.path_prefix.insert(0, str(path))

    # -- steps -----------------------------------------------------------
    def run(self) -> str:
        deadline = time.time() + int(self.job.get("timeout-minutes", 360)) * 60
        try:
            # Hosted runners supply Node even in Python shards without setup-node.
            if self.job_env.get("CI_PROTOCOL_SHARD"):
                self._prepend_path(install_node(self.job_env["NODE_VERSION"]))
            if self.facts["job"] == "integration-check":
                bindir = install_integration_postgres()
                self._prepend_path(bindir)
                self.exported["HUSHH_TEST_PG_BIN"] = str(bindir)
            self.run_steps(self.job.get("steps") or [], self.ctx, deadline)
        except LaneError as error:
            print(f"::error::{error}", flush=True)
            self.failed = True
        return "failure" if self.failed else "success"

    def run_steps(
        self, steps: list[Mapping[str, Any]], ctx: dict[str, Any], deadline: float
    ) -> None:
        for index, step in enumerate(steps):
            name = step.get("name") or step.get("uses") or f"step {index + 1}"
            step_ctx = dict(ctx)
            step_ctx["env"] = {**self.job_env, **self.exported}
            condition = step.get("if", "success()")
            run_it = gha.truthy(gha.evaluate(condition, step_ctx, status=self._status()))
            record = {
                "name": gha.render(str(name), step_ctx, status=self._status()),
                "outcome": "skipped",
                "conclusion": "skipped",
                "seconds": 0.0,
            }
            if run_it:
                started = time.time()
                if time.time() > deadline:
                    raise LaneError("Job timeout-minutes exceeded")
                step_env = self._render_env(step.get("env") or {}, step_ctx["env"], step_ctx)
                step_ctx["env"] = step_env
                ok = self._execute(step, step_ctx, step_env, deadline)
                continue_on_error = gha.truthy(
                    gha.render_value(
                        step.get("continue-on-error", False), step_ctx, status=self._status()
                    )
                )
                record.update(
                    outcome="success" if ok else "failure",
                    conclusion="success" if ok or continue_on_error else "failure",
                    seconds=round(time.time() - started, 1),
                )
                if not ok and not continue_on_error:
                    self.failed = True
            if step.get("id"):
                self.steps_ctx[step["id"]] = {
                    "outcome": record["outcome"],
                    "conclusion": record["conclusion"],
                    "outputs": self.steps_ctx.get(step["id"], {}).get("outputs", {}),
                }
            self.records.append(record)
            print(f"== {record['name']}: {record['conclusion']} ({record['seconds']}s)", flush=True)

    def _execute(
        self, step: Mapping[str, Any], ctx: dict[str, Any], env: dict[str, str], deadline: float
    ) -> bool:
        if "run" in step:
            return self._run_script(step, ctx, env, deadline)
        uses = str(step["uses"])
        action = uses.split("@")[0]
        raw_with = step.get("with") or {}
        if action in CACHE_ACTIONS:
            # key/restore-keys use hashFiles(), which gha_workflow does not evaluate;
            # render only path so immutable GCS restore can match hushh-webapp/.next/cache.
            inputs = (
                {"path": gha.render_value(raw_with["path"], ctx, status=self._status())}
                if "path" in raw_with
                else {}
            )
        else:
            inputs = {
                k: gha.render_value(v, ctx, status=self._status()) for k, v in raw_with.items()
            }
        return self._use(uses, inputs, step, ctx, deadline)

    def _run_script(
        self, step: Mapping[str, Any], ctx: dict[str, Any], env: dict[str, str], deadline: float
    ) -> bool:
        script = gha.render(step["run"], ctx, status=self._status())
        shell = step.get("shell")
        templates = {
            None: "bash -e {0}",
            "bash": "bash --noprofile --norc -eo pipefail {0}",
            "sh": "sh -e {0}",
            "python": "python {0}",
        }
        template = templates.get(shell, shell)
        if "{0}" not in str(template):
            raise LaneError(f"Unsupported shell {shell!r}")
        workdir = WORKSPACE / gha.render(
            step.get("working-directory", "."), ctx, status=self._status()
        )
        files = {
            name: self.temp / f"_{name.lower()}_{time.time_ns()}"
            for name in ("GITHUB_ENV", "GITHUB_OUTPUT", "GITHUB_PATH", "GITHUB_STEP_SUMMARY")
        }
        for path in files.values():
            path.touch()
        script_file = self.temp / f"step-{time.time_ns()}.sh"
        script_file.write_text(script, encoding="utf-8")
        process_env = self._process_env(env)
        process_env.update({name: str(path) for name, path in files.items()})
        argv = shlex.split(str(template).replace("{0}", str(script_file)))
        timeout = step.get("timeout-minutes")
        limit = min(deadline - time.time(), float(timeout) * 60 if timeout else 1e9)
        try:
            code = subprocess.run(
                argv, cwd=workdir, env=process_env, timeout=max(limit, 1)
            ).returncode
        except subprocess.TimeoutExpired:
            print(f"::error::Step timed out after {int(limit)}s", flush=True)
            code = 124
        self.exported.update(parse_command_file(files["GITHUB_ENV"]))
        for line in files["GITHUB_PATH"].read_text(encoding="utf-8").splitlines():
            if line.strip():
                self.path_prefix.insert(0, line.strip())
        if step.get("id"):
            self.steps_ctx.setdefault(step["id"], {})["outputs"] = parse_command_file(
                files["GITHUB_OUTPUT"]
            )
        return code == 0

    def _use(
        self,
        uses: str,
        inputs: Mapping[str, Any],
        step: Mapping[str, Any],
        ctx: dict[str, Any],
        deadline: float,
    ) -> bool:
        action = uses.split("@")[0]
        if action == "actions/checkout":
            if inputs.get("path") or (inputs.get("ref") and inputs["ref"] != self.github["sha"]):
                raise LaneError("checkout with a custom path or ref is not mirrored")
            head = subprocess.run(
                ["git", "rev-parse", "HEAD"],
                cwd=WORKSPACE,
                check=True,
                capture_output=True,
                text=True,
            ).stdout.strip()
            return head == self.github["sha"]
        if action == "actions/setup-node":
            self._prepend_path(install_node(str(inputs["node-version"])))
            if inputs.get("cache") == "npm":
                kind = cache.LOCKS.get(str(inputs.get("cache-dependency-path")))
                self.cache.restore(kind, self._process_env({}))
            return True
        if action == "actions/setup-python":
            shim = install_python(
                str(inputs["python-version"]), self.policy["toolchain"]["uv_bootstrap_version"]
            )
            self._prepend_path(shim)
            self.exported["pythonLocation"] = str(shim)
            return True
        if action == "astral-sh/setup-uv":
            self._prepend_path(
                install_uv(str(inputs["version"]), TOOLS / "uv" / str(inputs["version"]))
            )
            env = self._process_env({})
            if "UV_CACHE_DIR" not in env and self.cache.restore("uv", env):
                self.exported["UV_CACHE_DIR"] = str(HOME / ".cache/lane-uv")
            return True
        if action == "actions/setup-java":
            if str(inputs.get("distribution")) != "temurin":
                raise LaneError("Only the temurin Java distribution is mirrored")
            java_home = install_temurin(str(inputs["java-version"]))
            self.exported["JAVA_HOME"] = str(java_home)
            self.exported[f"JAVA_HOME_{inputs['java-version']}_X64"] = str(java_home)
            self._prepend_path(java_home / "bin")
            self.cache.restore("gradle", self._process_env({}))
            return True
        if action == "android-actions/setup-android":
            env = self._process_env({})
            sdk, paths = install_android(
                str(inputs.get("cmdline-tools-version", "12266719")),
                str(inputs.get("packages", "tools platform-tools")),
                env,
            )
            self.exported.update(ANDROID_HOME=str(sdk), ANDROID_SDK_ROOT=str(sdk))
            for path in paths:
                self._prepend_path(path)
            return True
        if action in CACHE_ACTIONS:
            cache_kind = CACHE_RESTORE_PATHS.get(str(inputs.get("path", "")))
            hit = (
                action == "actions/cache/restore"
                and cache_kind is not None
                and self.cache.restore(cache_kind, self._process_env({}))
            )
            if step.get("id"):
                self.steps_ctx.setdefault(step["id"], {})["outputs"] = {
                    "cache-hit": "true" if hit else "false"
                }
            return True
        if action == "actions/upload-artifact":
            return self._upload_artifact(inputs)
        if action.startswith("./"):
            return self._composite(action, inputs, ctx, deadline)
        raise LaneError(
            f"Action {uses} has no Cloud Build equivalent; add one to "
            "scripts/ci/cloudbuild_lane_runner.py"
        )

    def _upload_artifact(self, inputs: Mapping[str, Any]) -> bool:
        patterns = [p for p in str(inputs.get("path", "")).splitlines() if p.strip()]
        matches = [
            m for p in patterns for m in glob.glob(str(WORKSPACE / p.strip()), recursive=True)
        ]
        if not matches:
            mode = str(inputs.get("if-no-files-found", "warn"))
            print(f"No files for artifact {inputs.get('name')} ({mode})", flush=True)
            return mode != "error"
        target = ARTIFACTS / str(inputs.get("name", "artifact"))
        target.mkdir(parents=True, exist_ok=True)
        for match in matches:
            source = Path(match)
            if source.is_dir():
                shutil.copytree(source, target / source.name, dirs_exist_ok=True)
            else:
                shutil.copy2(source, target / source.name)
        return True

    def _composite(
        self, action: str, inputs: Mapping[str, Any], ctx: dict[str, Any], deadline: float
    ) -> bool:
        action_dir = WORKSPACE / action
        spec = gha.load_yaml(action_dir / "action.yml")
        runs = spec.get("runs") or {}
        if runs.get("using") != "composite":
            raise LaneError(f"{action} is not a composite action")
        resolved = {
            name: str(inputs.get(name, meta.get("default", "")))
            for name, meta in (spec.get("inputs") or {}).items()
        }
        child = dict(ctx)
        child["inputs"] = resolved
        child["github"] = dict(self.github, action_path=str(action_dir))
        before = self.failed
        self.run_steps(runs.get("steps") or [], child, deadline)
        child_failed = self.failed and not before
        self.failed = before  # the calling step records the composite's failure
        return not child_failed


def _as_list(value: Any) -> list[str]:
    if value is None:
        return []
    return [value] if isinstance(value, str) else list(value)


# ---------------------------------------------------------------------------
# Services (root): containers on the cloudbuild network + localhost forwards
# ---------------------------------------------------------------------------
class DockerSocket(http.client.HTTPConnection):
    def __init__(self) -> None:
        super().__init__("localhost", timeout=600)

    def connect(self) -> None:
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.connect(DOCKER_SOCKET)


def docker(method: str, path: str, body: Any = None) -> Any:
    connection = DockerSocket()
    payload = json.dumps(body) if body is not None else None
    connection.request(method, path, body=payload, headers={"Content-Type": "application/json"})
    response = connection.getresponse()
    raw = response.read()
    if response.status >= 400:
        raise LaneError(f"Docker {method} {path}: {response.status} {raw[:300]!r}")
    try:
        return json.loads(raw) if raw else {}
    except json.JSONDecodeError:
        return {}


def _duration_ns(text: str) -> int:
    match = re.fullmatch(r"(\d+)(ms|s|m)", text)
    if not match:
        raise LaneError(f"Unsupported duration {text}")
    scale = {"ms": 10**6, "s": 10**9, "m": 60 * 10**9}[match.group(2)]
    return int(match.group(1)) * scale


def parse_service_options(options: str) -> dict[str, Any]:
    tokens = shlex.split(options or "")
    health: dict[str, Any] = {}
    index = 0
    while index < len(tokens):
        flag = tokens[index]
        value = tokens[index + 1] if index + 1 < len(tokens) else ""
        index += 2
        if flag == "--health-cmd":
            health["Test"] = ["CMD-SHELL", value]
        elif flag == "--health-interval":
            health["Interval"] = _duration_ns(value)
        elif flag == "--health-timeout":
            health["Timeout"] = _duration_ns(value)
        elif flag == "--health-retries":
            health["Retries"] = int(value)
        elif flag == "--health-start-period":
            health["StartPeriod"] = _duration_ns(value)
        else:
            raise LaneError(f"Service option {flag} is not mirrored")
    return health


def start_services(job: Mapping[str, Any], ctx: Mapping[str, Any]) -> list[tuple[int, str, int]]:
    forwards: list[tuple[int, str, int]] = []
    for name, service in (job.get("services") or {}).items():
        image = gha.render(service["image"], ctx)
        repository, _, reference = image.partition("@")
        if not reference:
            slash = repository.rfind("/")
            colon = repository.rfind(":")
            repository, reference = (
                (repository[:colon], repository[colon + 1 :])
                if colon > slash
                else (repository, "latest")
            )
        query = urllib.parse.urlencode({"fromImage": repository, "tag": reference})
        docker("POST", f"/images/create?{query}")
        env = [f"{k}={gha.render(v, ctx)}" for k, v in (service.get("env") or {}).items()]
        body = {
            "Image": image,
            "Env": env,
            "Healthcheck": parse_service_options(service.get("options", "")),
            "HostConfig": {"NetworkMode": CLOUDBUILD_NETWORK},
            "NetworkingConfig": {"EndpointsConfig": {CLOUDBUILD_NETWORK: {"Aliases": [name]}}},
        }
        created = docker("POST", f"/containers/create?name={name}", body)
        docker("POST", f"/containers/{created['Id']}/start")
        for mapping in service.get("ports") or []:
            host, _, container = str(mapping).partition(":")
            forwards.append((int(host), name, int(container or host)))
        deadline = time.time() + 180
        while time.time() < deadline:
            state = docker("GET", f"/containers/{created['Id']}/json")["State"]
            health = (state.get("Health") or {}).get("Status", "healthy")
            if health == "healthy":
                break
            if not state.get("Running"):
                raise LaneError(f"Service {name} exited")
            time.sleep(2)
        else:
            raise LaneError(f"Service {name} never became healthy")
        print(f"Service {name} ({image}) healthy", flush=True)
    return forwards


def _pipe(source: socket.socket, sink: socket.socket) -> None:
    try:
        while chunk := source.recv(65536):
            sink.sendall(chunk)
    except OSError:
        pass
    finally:
        for sock in (source, sink):
            try:
                sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass


def forward(listen: int, target: str, port: int) -> None:
    server = socket.create_server(("127.0.0.1", listen), reuse_port=False)
    while True:
        client, _ = server.accept()
        try:
            upstream = socket.create_connection((target, port), timeout=30)
        except OSError:
            client.close()
            continue
        # Bound connection setup only. Pooled DB connections can be idle until teardown.
        upstream.settimeout(None)
        threading.Thread(target=_pipe, args=(client, upstream), daemon=True).start()
        threading.Thread(target=_pipe, args=(upstream, client), daemon=True).start()


# ---------------------------------------------------------------------------
# Commands
# ---------------------------------------------------------------------------
def _policy() -> dict[str, Any]:
    """Policy from the trusted base copy this runner was extracted with."""
    path = Path(__file__).resolve().parents[2] / "config" / "ci-governance.json"
    return json.loads(path.read_text(encoding="utf-8"))["ci_compute_backend"]


CGROUP_ROOT = Path("/sys/fs/cgroup")
CGROUP_UNLIMITED_BYTES = 1 << 60


def _parse_cgroup_bytes(raw: str) -> int | None:
    text = raw.strip()
    if not text.isdigit():
        return None
    value = int(text)
    if value < 0 or value >= CGROUP_UNLIMITED_BYTES:
        return None
    return value


def _read_cgroup_bytes(path: Path) -> int | None:
    try:
        return _parse_cgroup_bytes(path.read_text(encoding="utf-8"))
    except OSError:
        return None


def _read_cgroup_stat_bytes(path: Path, key: str) -> int | None:
    try:
        text = path.read_text(encoding="utf-8")
    except OSError:
        return None
    prefix = f"{key} "
    for line in text.splitlines():
        if line.startswith(prefix):
            return _parse_cgroup_bytes(line[len(prefix) :])
    return None


def _bytes_to_mib(value: int | None) -> float | None:
    return round(value / (1024 * 1024), 1) if value is not None else None


def read_cgroup_memory_metrics(cgroup_root: Path | None = None) -> dict[str, Any]:
    """Read peak (incl. file cache) and end-of-lane RSS/anon memory (MiB) from cgroup v2 or v1."""
    root = CGROUP_ROOT if cgroup_root is None else cgroup_root
    layouts = (
        ("v2", root / "memory.peak", root / "memory.stat", "anon"),
        (
            "v1",
            root / "memory" / "memory.max_usage_in_bytes",
            root / "memory" / "memory.stat",
            "total_rss",
        ),
        ("v1", root / "memory.max_usage_in_bytes", root / "memory.stat", "total_rss"),
    )
    for version, peak_path, stat_path, rss_key in layouts:
        peak_mib = _bytes_to_mib(_read_cgroup_bytes(peak_path))
        rss_mib = _bytes_to_mib(_read_cgroup_stat_bytes(stat_path, rss_key))
        if peak_mib is not None or rss_mib is not None:
            return {
                "peak_memory_mib": peak_mib,
                "rss_memory_mib": rss_mib,
                "cgroup_version": version,
            }
    return {"peak_memory_mib": None, "rss_memory_mib": None, "cgroup_version": None}


def bound_protocol_memory(cgroup_root: Path | None = None) -> None:
    """Give workspace guards a real cgroup v2 limit instead of the 2 GiB Pod fallback."""
    cgroup = CGROUP_ROOT if cgroup_root is None else cgroup_root
    maximum = cgroup / "memory.max"
    if not maximum.exists():
        v1_usage = cgroup / "memory" / "memory.usage_in_bytes"
        v1_limit = cgroup / "memory" / "memory.limit_in_bytes"
        if v1_usage.exists() or v1_limit.exists():
            usage_mib = _bytes_to_mib(_read_cgroup_bytes(v1_usage))
            limit_mib = _bytes_to_mib(_read_cgroup_bytes(v1_limit))
            usage_label = f"{usage_mib:.1f} MiB" if usage_mib is not None else "unknown"
            limit_label = f"{limit_mib:.1f} MiB" if limit_mib is not None else "unlimited"
            print(
                f"Protocol worker uses cgroup v1 (usage={usage_label}, limit={limit_label}); "
                "leaving uncapped",
                flush=True,
            )
            return
        print("Protocol worker has no cgroup memory controller", flush=True)
        return
    limit = maximum.read_text().strip()
    if limit == "max":
        # Only update this ephemeral step, before starting any service or PR command.
        # Docker defaults its hostname to the first 12 characters of its container ID.
        host = socket.gethostname()
        if not re.fullmatch(r"[a-f0-9]{12}", host):
            raise LaneError("Cannot identify protocol container from Docker hostname")
        info = docker("GET", f"/containers/{host}/json")
        cid = info["Id"]
        if (
            not re.fullmatch(host + r"[a-f0-9]{52}", cid)
            or info["Config"]["Hostname"] != host
            or not info["State"]["Running"]
        ):
            raise LaneError("Protocol container identity mismatch")
        if info["HostConfig"]["Memory"] != 0:
            raise LaneError("Docker and cgroup disagree on protocol memory limit")
        # Leave a quarter of this worker for the host and separate Postgres service.
        pages = os.sysconf("SC_PHYS_PAGES")
        budget = (pages * 3 // 4) * os.sysconf("SC_PAGE_SIZE")
        docker("POST", f"/containers/{cid}/update", {"Memory": budget, "MemorySwap": budget})
        limit = maximum.read_text().strip()
        if limit != str(budget):
            raise LaneError("Protocol memory limit did not take effect")
    current = (cgroup / "memory.current").read_text().strip()
    shm = shutil.disk_usage("/dev/shm")
    print(f"Protocol memory {current}/{limit} bytes, shm {shm.used}/{shm.total} bytes", flush=True)


def cmd_services(args: argparse.Namespace) -> int:
    facts = facts_from(args)
    _, job = load_job(facts)
    # Scope the root operation to coordinator facts, never an env key in the PR.
    if facts["job"] in {"protocol-check", "protocol-check-two", "protocol-check-three"}:
        bound_protocol_memory()
    ctx = {"github": {"sha": facts["sha"]}, "env": {}, "inputs": {}, "vars": {}}
    for listen, target, port in start_services(job, ctx):
        subprocess.Popen(
            [sys.executable, __file__, "forward", str(listen), target, str(port)],
            start_new_session=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        print(f"Forwarding 127.0.0.1:{listen} -> {target}:{port}", flush=True)
    return 0


def cmd_run(args: argparse.Namespace) -> int:
    facts = facts_from(args)
    workflow, job = load_job(facts)
    started = time.time()
    runner = JobRunner(facts, workflow, job, _policy())
    conclusion = runner.run()
    memory = read_cgroup_memory_metrics()
    if memory["cgroup_version"] is not None:
        peak_s = (
            f"{memory['peak_memory_mib']:.1f}" if memory["peak_memory_mib"] is not None else "?"
        )
        rss_s = f"{memory['rss_memory_mib']:.1f}" if memory["rss_memory_mib"] is not None else "?"
        print(
            f"Lane memory (cgroup {memory['cgroup_version']}): "
            f"peak={peak_s} MiB (incl. file cache), rss_at_end={rss_s} MiB",
            flush=True,
        )
    if runner.job_env.get("CI_PROTOCOL_SHARD"):
        try:
            events = (CGROUP_ROOT / "memory.events").read_text(encoding="utf-8").split()
        except OSError:
            events = []
        if events:
            print(f"Protocol memory.events: {' '.join(events)}", flush=True)
    result = {
        "lane": f"{facts['job']}@{facts['shard']}" if facts.get("shard") else facts["job"],
        "job": facts["job"],
        "shard": facts.get("shard", ""),
        "sha": facts["sha"],
        "event": facts["event"],
        "conclusion": conclusion,
        "compute": "cloudbuild",
        "seconds": round(time.time() - started, 1),
        "peak_memory_mib": memory["peak_memory_mib"],
        "rss_memory_mib": memory["rss_memory_mib"],
        "cgroup_version": memory["cgroup_version"],
        "steps": runner.records,
        "cache": runner.cache.stats,
    }
    print("HUSSH_CACHE " + json.dumps(runner.cache.stats), flush=True)
    Path(args.result).write_text(json.dumps(result, indent=2), encoding="utf-8")
    # One word for the verdict step, whose image has no Python to parse JSON.
    Path(f"{args.result}.conclusion").write_text(conclusion, encoding="utf-8")
    print(f"Lane {result['lane']}: {conclusion} in {result['seconds']}s", flush=True)
    return 0


def cmd_verdict(args: argparse.Namespace) -> int:
    path = Path(args.result)
    if not path.exists():
        print("No lane result was written; the lane did not finish.", flush=True)
        return 1
    result = json.loads(path.read_text(encoding="utf-8"))
    if args.upload:
        uploaded = subprocess.run(
            ["gcloud", "storage", "cp", "--quiet", str(path), args.upload]
        ).returncode
        if uploaded != 0:
            print("Result upload failed; the build status still carries the verdict.", flush=True)
    print(f"Verdict for {result['lane']}: {result['conclusion']}", flush=True)
    return 0 if result["conclusion"] == "success" else 1


def cmd_forward(args: argparse.Namespace) -> int:
    forward(args.listen, args.target, args.port)
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)
    for name, func in (("services", cmd_services), ("run", cmd_run)):
        command = sub.add_parser(name)
        source = command.add_mutually_exclusive_group(required=True)
        source.add_argument("--facts-b64")
        source.add_argument("--facts-file")
        command.add_argument("--result", default="/workspace/lane-result.json")
        command.set_defaults(func=func)
    verdict = sub.add_parser("verdict")
    verdict.add_argument("--result", default="/workspace/lane-result.json")
    verdict.add_argument("--upload", default="")
    verdict.set_defaults(func=cmd_verdict)
    fwd = sub.add_parser("forward")
    fwd.add_argument("listen", type=int)
    fwd.add_argument("target")
    fwd.add_argument("port", type=int)
    fwd.set_defaults(func=cmd_forward)
    args = parser.parse_args(argv)
    return int(args.func(args))


if __name__ == "__main__":
    raise SystemExit(main())
