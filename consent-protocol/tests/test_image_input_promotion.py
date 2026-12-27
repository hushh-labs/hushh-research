"""An image moves between environments only when its real inputs are identical."""

from __future__ import annotations

import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[2]
CI = ROOT / "scripts/ci"
UAT_POD = "us-central1-docker.pkg.dev/hushh-pda-uat/one-pod-release/consent-protocol-pod"
PROD_POD = "us-central1-docker.pkg.dev/hushh-pda/one-pod-release/consent-protocol-pod"
DIGEST = "sha256:" + "a" * 64
IGNORE = "tests/\ndocs/\n"


def _load(name: str, file: str):
    spec = importlib.util.spec_from_file_location(name, CI / file)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


inputs = _load("image_input_manifest", "image_input_manifest.py")


def _git(repo: Path, *args: str) -> str:
    return subprocess.run(  # noqa: S603 - fixed git arguments in a scratch repo
        ["git", *args],  # noqa: S607
        cwd=repo,
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()


def _commit(repo: Path, **files: str) -> str:
    for name, body in files.items():
        path = repo / name.replace("__", "/")
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(body)
    _git(repo, "add", "-A")
    _git(repo, "commit", "-q", "--allow-empty", "-m", "c")
    return _git(repo, "rev-parse", "HEAD")


@pytest.fixture
def repo(tmp_path):
    root = tmp_path / "repo"
    root.mkdir()
    _git(root, "init", "-q")
    _git(root, "config", "user.email", "ci@example.com")
    _git(root, "config", "user.name", "CI")
    _git(root, "config", "commit.gpgsign", "false")
    for path, body in {
        ".gcloudignore": IGNORE,
        "consent-protocol/.dockerignore": IGNORE,
        "consent-protocol/server.py": "app = 1\n",
        "consent-protocol/tests/test_a.py": "a\n",
        "contracts/a.json": "{}\n",
        "deploy/backend-image.cloudbuild.yaml": "steps: []\n",
        "deploy/pod-image.cloudbuild.yaml": "steps: []\n",
        "hushh-webapp/page.tsx": "a\n",
    }.items():
        (root / path).parent.mkdir(parents=True, exist_ok=True)
        (root / path).write_text(body)
    return root


@pytest.mark.parametrize("kind", ["backend", "pod"])
def test_a_release_merge_with_the_same_inputs_matches(repo, kind):
    first = _commit(repo)
    merge = _commit(
        repo, **{"hushh-webapp__page.tsx": "b\n", "consent-protocol__tests__test_a.py": "b\n"}
    )
    assert first != merge
    assert inputs.require_same_inputs(repo, first, merge, kind) == inputs.manifest_sha256(
        repo, merge, kind
    )
    assert inputs.matching(repo, [first], merge, kind) == [first]


@pytest.mark.parametrize(
    "path,body",
    [
        ("consent-protocol/server.py", "app = 2\n"),
        ("consent-protocol/new.py", "x\n"),
        ("contracts/a.json", '{"a":1}\n'),
        (".gcloudignore", IGNORE + "extra/\n"),
        ("consent-protocol/.dockerignore", IGNORE + "extra/\n"),
        ("deploy/backend-image.cloudbuild.yaml", "steps: [1]\n"),
    ],
)
def test_any_changed_input_refuses_reuse(repo, path, body):
    first = _commit(repo)
    (repo / path).write_text(body)
    changed = _commit(repo)
    with pytest.raises(inputs.InputsUnavailable, match="inputs differ"):
        inputs.require_same_inputs(repo, first, changed, "backend")
    assert inputs.matching(repo, [first], changed, "backend") == []


def test_file_mode_rename_and_kind_are_part_of_the_inputs(repo):
    first = _commit(repo)
    (repo / "consent-protocol/server.py").chmod(0o755)
    mode = _commit(repo)
    (repo / "consent-protocol/server.py").rename(repo / "consent-protocol/main.py")
    renamed = _commit(repo)
    hashes = {inputs.manifest_sha256(repo, c, "backend") for c in (first, mode, renamed)}
    assert len(hashes) == 3
    assert inputs.manifest_sha256(repo, first, "pod") not in hashes


@pytest.mark.parametrize("ignore", ["consent-protocol/.dockerignore", ".gcloudignore"])
@pytest.mark.parametrize("body", ["docs/\n", IGNORE + "!tests/keep.py\n"])
def test_tests_count_as_soon_as_a_filter_could_ship_them(repo, ignore, body):
    (repo / ignore).write_text(body)
    first = _commit(repo)
    changed = _commit(repo, **{"consent-protocol__tests__test_a.py": "b\n"})
    with pytest.raises(inputs.InputsUnavailable):
        inputs.require_same_inputs(repo, first, changed, "backend")


def test_missing_input_unknown_commit_and_submodule_fail_closed(repo):
    first = _commit(repo)
    with pytest.raises(inputs.InputsUnavailable):
        inputs.manifest_sha256(repo, "e" * 40, "backend")
    with pytest.raises(inputs.InputsUnavailable):
        inputs.manifest_sha256(repo, first[:12], "backend")
    assert inputs.matching(repo, ["e" * 40, first], first, "backend") == [first]
    shutil.rmtree(repo / "contracts")
    with pytest.raises(inputs.InputsUnavailable, match="incomplete"):
        inputs.manifest_sha256(repo, _commit(repo), "backend")
    _git(repo, "update-index", "--add", "--cacheinfo", f"160000,{first},contracts/sub")
    _git(repo, "commit", "-qm", "sub")
    with pytest.raises(inputs.InputsUnavailable, match="unsupported"):
        inputs.manifest_sha256(repo, _git(repo, "rev-parse", "HEAD"), "backend")


def test_the_same_commit_is_always_preferred(repo):
    first, second = _commit(repo), _commit(repo)
    assert inputs.matching(repo, [first, second], second, "backend") == [second, first]


def test_real_filters_still_exclude_what_the_comparison_drops():
    head = _git(ROOT, "rev-parse", "HEAD")
    assert inputs._dropped(ROOT, head) == ("consent-protocol/tests/", "consent-protocol/docs/")
    # The recipes compared are the ones the release lanes submit.
    for lane in ("dev-implementation", "uat-implementation", "production"):
        workflow = (ROOT / f".github/workflows/deploy-{lane}.yml").read_text()
        assert "--config=deploy/backend-image.cloudbuild.yaml" in workflow
    assert inputs.RECIPES["backend"] == ("deploy/backend-image.cloudbuild.yaml",)


# --- UAT reuses a Dev image -----------------------------------------------------


def _acceptance(monkeypatch, repo, titles, accepted):
    module = _load("verify_predecessor_for_inputs", "verify-predecessor-acceptance.py")
    client = module.GitHub()
    runs = [{"id": i, "display_title": t} for i, t in enumerate(titles, 1)]
    monkeypatch.setattr(client, "read", lambda path, **_: {"workflow_runs": runs})
    monkeypatch.setattr(client, "attempt_pins", lambda _env, run: [{"run_id": run}])

    def accept(pin, environment, sha, service):
        assert (environment, service) == ("dev", "backend")
        result = accepted.get((pin["run_id"], sha))
        if result is None:
            raise module.Refused("not healthy")
        return result

    monkeypatch.setattr(client, "accept", accept)
    return module, client


def test_uat_takes_only_a_healthy_dev_image_with_identical_inputs(repo, monkeypatch):
    other = _commit(repo)
    dev = _commit(repo, **{"consent-protocol__server.py": "app = 3\n"})
    target = _commit(repo, **{"hushh-webapp__page.tsx": "z\n"})
    image = {"image_reference": f"gcr.io/hushh-pda-dev/consent-protocol@{DIGEST}"}
    titles = [f"Dev · app {other}", "Dev · no commit", f"Dev · app {dev}", f"Dev · app {dev}"]
    module, client = _acceptance(
        monkeypatch, repo, titles, {(1, other): {"image_reference": "wrong"}, (4, dev): image}
    )
    found = client.backend_image_for_inputs("dev", target, repo)
    assert found["image_reference"] == image["image_reference"]
    assert found["accepted_sha"] == dev
    assert found["image_inputs_sha256"] == inputs.manifest_sha256(repo, target, "backend")


@pytest.mark.parametrize("accepted", [{}, {"image": None}])
def test_uat_reuses_nothing_without_a_receipt_or_image_proof(repo, monkeypatch, accepted):
    dev = _commit(repo)
    target = _commit(repo)
    receipts = {(1, dev): {"run_id": 1}} if accepted else {}
    module, client = _acceptance(monkeypatch, repo, [f"app {dev}"], receipts)
    with pytest.raises(module.MissingAcceptance):
        client.backend_image_for_inputs("dev", target, repo)


@pytest.mark.parametrize("lookup", ["found", "refused"])
def test_a_release_merge_builds_from_source_when_nothing_is_proven(tmp_path, lookup):
    steps = yaml.safe_load((ROOT / ".github/workflows/deploy-uat-implementation.yml").read_text())[
        "jobs"
    ]["deploy"]["steps"]
    script = next(
        s["run"] for s in steps if s.get("name") == "Resolve the exact accepted Dev backend image"
    )
    script = script.replace("${{ steps.resolve-sha.outputs.sha }}", "f" * 40)
    script = script.replace("/tmp/", f"{tmp_path}/")  # noqa: S108
    (tmp_path / "uat-predecessor-acceptance.json").write_text('{"kind": "uat-exact-ci"}')
    tools = tmp_path / "release-tools"
    tools.mkdir()
    (tools / "verify-predecessor-acceptance.py").write_text(
        "import sys, pathlib\n"
        "assert sys.argv[1:4] == ['backend-image-inputs', '--environment', 'dev']\n"
        + (
            'pathlib.Path(sys.argv[-1]).write_text(\'{"image_reference": "x"}\')\n'
            if lookup == "found"
            else "sys.exit(1)\n"
        )
    )
    subprocess.run(  # noqa: S603 - authored workflow step with a stub tool
        [shutil.which("bash"), "-c", script],
        env={**os.environ, "RUNNER_TEMP": str(tmp_path)},
        check=True,
        capture_output=True,
    )
    pin = json.loads((tmp_path / "uat-dev-backend-image.json").read_text())
    assert pin == ({"image_reference": "x"} if lookup == "found" else {})


# --- Production reuses the UAT agent image ---------------------------------------


def _reuse(tmp_path, repo, target, *, copied=DIGEST, destination=None):
    tools = tmp_path / "tools"
    tools.mkdir()
    for name in ("reuse-uat-pod-image.sh", "image_input_manifest.py"):
        shutil.copy(CI / name, tools / name)
    binaries = tmp_path / "bin"
    binaries.mkdir()
    log = tmp_path / "log"
    for name, body in {
        "docker": f'echo "$@" >> "{log}"',
        "gcloud": f"printf %s '{copied}'",
        "git": f'[ "$1" = fetch ] && exit 0; exec "{shutil.which("git")}" "$@"',
    }.items():
        (binaries / name).write_text(f"#!/usr/bin/env bash\n{body}\n")
        (binaries / name).chmod(0o755)
    result = subprocess.run(  # noqa: S603 - authored script with stubbed cloud tools
        [
            shutil.which("bash"),
            str(tools / "reuse-uat-pod-image.sh"),
            target,
            destination or f"{PROD_POD}:prod-{target}-42-1",
        ],
        cwd=repo,
        env={**os.environ, "PATH": f"{binaries}:{os.environ['PATH']}"},
        capture_output=True,
        text=True,
        timeout=30,
    )
    return result, log.read_text() if log.exists() else ""


def _release(repo, commit, name, pod_image=f"{UAT_POD}@{DIGEST}"):
    message = f"Last known good\nsha: {commit}\n"
    if pod_image:
        message += f"pod_image: {pod_image}\n"
    _git(repo, "tag", "-a", f"deployed/uat/{commit[:8]}-{name}", commit, "-m", message)


def test_production_copies_the_exact_agent_image_uat_proved(tmp_path, repo):
    released = _commit(repo)
    _release(repo, released, "1")
    target = _commit(repo, **{"hushh-webapp__page.tsx": "z\n"})
    result, log = _reuse(tmp_path, repo, target)
    assert result.returncode == 0, result.stderr
    assert result.stdout.strip() == f"{UAT_POD}@{DIGEST}"
    assert log.strip() == (
        f"buildx imagetools create --tag {PROD_POD}:prod-{target}-42-1 {UAT_POD}@{DIGEST}"
    )


@pytest.mark.parametrize("scenario", ["no-release", "no-record", "different-inputs"])
def test_production_builds_when_no_agent_image_is_proven(tmp_path, repo, scenario):
    released = _commit(repo)
    if scenario != "no-release":
        _release(repo, released, "1", None if scenario == "no-record" else f"{UAT_POD}@{DIGEST}")
    change = {"consent-protocol__server.py": "app = 9\n"} if scenario == "different-inputs" else {}
    result, log = _reuse(tmp_path, repo, _commit(repo, **change))
    assert result.returncode == 0, result.stderr
    assert result.stdout == "" and log == ""


@pytest.mark.parametrize(
    "recorded",
    [
        f"{UAT_POD}:latest",
        f"{UAT_POD}@sha256:short",
        f"gcr.io/other/pod@{DIGEST}",
        f"x {UAT_POD}@{DIGEST}",
    ],
)
def test_tampered_agent_image_record_stops_the_release(tmp_path, repo, recorded):
    released = _commit(repo)
    _release(repo, released, "1", recorded)
    result, log = _reuse(tmp_path, repo, released)
    assert result.returncode != 0 and result.stdout == "" and log == ""


def test_changed_copy_and_unexpected_destination_stop_the_release(tmp_path, repo):
    released = _commit(repo)
    _release(repo, released, "1")
    result, _ = _reuse(tmp_path, repo, released, copied="sha256:" + "b" * 64)
    assert result.returncode != 0 and result.stdout == ""
    shutil.rmtree(tmp_path / "tools")
    shutil.rmtree(tmp_path / "bin")
    (tmp_path / "log").unlink()
    result, log = _reuse(tmp_path, repo, released, destination=f"{PROD_POD}:latest")
    assert result.returncode != 0 and log == ""


def test_agent_reuse_is_off_by_default_and_never_skips_the_join():
    steps = yaml.safe_load((ROOT / ".github/workflows/deploy-production.yml").read_text())["jobs"][
        "deploy"
    ]["steps"]
    start = next(s for s in steps if s.get("id") == "start-pod-image-build")
    assert start["env"]["REUSE_UAT_POD_IMAGE"] == (
        "${{ vars.PRODUCTION_REUSE_UAT_POD_IMAGE || 'false' }}"
    )
    join = next(s for s in steps if s.get("id") == "reconcile-prod-sandbox-cluster")["run"]
    assert join.index('if [ -z "$REUSED_POD_IMAGE" ]') < join.index("--wait-only")


# --- One digest, any environment ---------------------------------------------------


def test_the_agent_image_names_its_source_and_never_an_environment():
    recipe = (ROOT / "deploy/pod-image.cloudbuild.yaml").read_text()
    assert '--build-arg "POD_IMAGE_TAG=src-${_DEPLOY_SHA}"' in recipe
    build = recipe.split("docker buildx build", 1)[1].split("--push", 1)[0]
    assert "_DEPLOY_ENV" not in build


@pytest.mark.parametrize(
    "tag,expected",
    [("uat-" + "a" * 40 + "-7-1", True), ("", False), ('x"\n  evil: 1', None), ("-bad", None)],
)
def test_the_cluster_tells_agents_their_release_name(tag, expected):
    source = (ROOT / "scripts/deploy/reconcile-sandbox-cluster.sh").read_text()
    start = source.index('POD_IMAGE_TAG_ENV=""')
    block = source[start : source.index('SANDBOX_NOTICES_ENV=""', start)]
    result = subprocess.run(  # noqa: S603 - authored block with a fixed prefix
        [
            shutil.which("bash"),
            "-euc",
            block + "\ncat <<EOF\nenv:\n            - name: A\n"
            "              value: b${POD_IMAGE_TAG_ENV}\nEOF",
        ],
        env={**os.environ, "DEPLOY_ENV": "uat", "EXPECTED_TAG": tag},
        capture_output=True,
        text=True,
    )
    if expected is None:
        assert result.returncode != 0
        return
    rows = yaml.safe_load(result.stdout)["env"]
    names = {row["name"]: row["value"] for row in rows}
    assert names.get("HUSSH_POD_IMAGE_TAG") == (tag if expected else None)
    assert "virgin_pool_v1${SANDBOX_NOTICES_ENV}${POD_IMAGE_TAG_ENV}" in source


@pytest.mark.parametrize("image", ["", f"{UAT_POD}@{DIGEST}"])
def test_a_healthy_release_records_its_agent_image_only_when_it_has_one(repo, image):
    sha = _commit(repo)
    remote = repo.parent / "remote.git"
    _git(repo, "init", "-q", "--bare", str(remote))
    _git(repo, "remote", "add", "origin", str(remote))
    subprocess.run(  # noqa: S603 - authored script against a scratch remote
        [shutil.which("bash"), str(CI / "tag-last-known-good.sh")],
        cwd=repo,
        env={**os.environ, "ENVIRONMENT": "uat", "SHA": sha, "POD_IMAGE_REFERENCE": image},
        check=True,
        capture_output=True,
    )
    note = _git(repo, "for-each-ref", "--format=%(contents)", "refs/tags/deployed/uat/")
    assert (f"pod_image: {image}" in note.splitlines()) if image else ("pod_image" not in note)


@pytest.mark.parametrize("environment", ["dev-implementation", "uat-implementation", "production"])
def test_the_release_verifier_starts_from_the_tools_each_lane_preserves(environment, tmp_path):
    """It loads its sibling at start, so a lane that copies only one loses its receipt."""
    lane = (ROOT / f".github/workflows/deploy-{environment}.yml").read_text()
    tools, checkout = tmp_path / "release-tools", tmp_path / "older" / "scripts/ci"
    tools.mkdir()
    checkout.mkdir(parents=True)
    lines = lane.replace("\\\n", " ").splitlines()
    for line in lines:
        words = line.split()
        if words[:1] == ["cp"] and words[-1].startswith('"${RUNNER_TEMP}/release-tools/'):
            for source in words[1:-1]:
                if re.fullmatch(r"scripts/ci/[\w-]+\.py", source):
                    shutil.copy(ROOT / source, tools)
    for names in re.findall(r'for tool in ([^;]+); do\s+cp "scripts/ci/\$tool"', "\n".join(lines)):
        for name in names.split():
            shutil.copy(CI / name, tools)
    places = [tools]
    if environment == "production":
        # An older application gets current tools back in its own scripts folder.
        restored = set(
            re.findall(r'"\$\{RUNNER_TEMP\}/release-tools/([\w-]+\.py)"[^\n]* scripts/ci/', lane)
        )
        loops = re.findall(
            r'for tool in ([^;]+); do\s+cp "\$\{RUNNER_TEMP\}/release-tools/\$tool" "scripts/ci/',
            lane,
        )
        for name in restored | {word for loop in loops for word in loop.split()}:
            if (tools / name).is_file():
                shutil.copy(tools / name, checkout)
        places.append(checkout)
    for place in places:
        started = subprocess.run(  # noqa: S603 - the lane's own preserved tool
            [sys.executable, "-B", str(place / "verify-predecessor-acceptance.py"), "--help"],
            capture_output=True,
            text=True,
        )
        assert started.returncode == 0, started.stderr[-400:]
