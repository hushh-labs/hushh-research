"""The per-user-pod journey's configuration, proved by RUNNING the deploy script.

Before this, `grep -r PERSONAL_AGENT deploy/ scripts/deploy/` returned nothing. Every
flag behind the personal-agent path existed in `runtime_settings` and defaulted OFF, so
in every environment:

  * `personal_agent_enabled()` was False, so the surface 404'd;
  * `HUSSH_GCP_BACKEND_LIVE` was unset, so `GcpBackend` stayed in PLAN MODE -- it
    returned a rendered config and never called Cloud Run, which reads as success at
    every layer above it;
  * `HUSSH_POD_INVOKER_MEMBER` was unset, so no pod was invokable by anyone.

A validated AI key therefore left the registry row at `pending` and nothing -- no code,
no log line, no alert -- said so.

WHY THIS EXECUTES THE SCRIPT INSTEAD OF GREPPING IT
---------------------------------------------------
The other deploy-contract tests in this directory read the file as text. That proves a
string is present; it does not prove the branch containing it ever runs, and every one
of these values sits inside a `_DEPLOY_ENV == dev` conditional. A grep would pass just
as happily if the guard were inverted.

So this puts a stub `gcloud` on PATH, runs the real script, and reads the real argv of
the real `gcloud run deploy` call. The env list is parsed out of the YAML rather than
restated here, so a variable added to the script but not to the YAML `env:` block fails
here too (`set -u`), from the runtime side rather than the textual one.
"""

from __future__ import annotations

import base64
import json
import os
import re
import subprocess
import sys
from pathlib import Path

import pytest

from tests._deploy_contract import BACKEND_CLOUDBUILD, BACKEND_DEPLOY_SCRIPT

REPO_ROOT = Path(__file__).resolve().parents[2]
PROJECT = "hushh-pda-dev"
RUNTIME_SA = f"consent-protocol-runtime@{PROJECT}.iam.gserviceaccount.com"
HUB_URL = "https://consent-protocol-abc123-uc.a.run.app"

# Answers every gcloud read the script makes on its way to the deploy, then records the
# deploy's argv instead of performing it. `bindings.role=` is echoed back from the
# filter so both IAM preflights pass without the stub knowing which roles exist.
_GCLOUD_STUB = f"""#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$GCLOUD_CALLS"
case "$1 $2" in
  "run deploy")
    for arg in "$@"; do printf '%s\\n' "$arg" >> "$DEPLOY_ARGV"; done
    exit 0 ;;
  "run services")
    if [[ "$*" == *"--format=json(status.traffic,status.latestReadyRevisionName)"* ]]; then
      printf '%s\\n' "$HUSSH_TEST_SERVICE_TRAFFIC"; exit 0
    fi
    echo "{HUB_URL}" ; exit 0 ;;
  "run revisions")
    [[ "${{HUSSH_TEST_RELEASE_READ_FAIL:-false}}" != true ]] || exit 1
    printf '%s\\n' "$HUSSH_TEST_RELEASE_CONTAINERS"; exit 0 ;;
  "services list") echo "aiplatform.googleapis.com" ; exit 0 ;;
  "secrets versions") echo "ENABLED" ; exit 0 ;;
  "projects get-iam-policy")
    for arg in "$@"; do
      if [[ "$arg" == *"bindings.role="* ]]; then
        role="${{arg#*bindings.role=}}"; echo "${{role%% *}}"
      fi
    done
    exit 0 ;;
esac
exit 0
"""


def _yaml_env_names() -> list[str]:
    """The `_FOO=${{_FOO}}` passthrough list in the deploy step -- the script's whole
    input surface, since `set -u` makes any omission fatal."""
    text = BACKEND_CLOUDBUILD.read_text(encoding="utf-8")
    return sorted(set(re.findall(r'^\s+- "(_[A-Z0-9_]+)=\$\{_[A-Z0-9_]+\}"', text, re.M)))


def _yaml_env_entries() -> list[str]:
    """The deploy-backend step's `env:` entries, verbatim (`NAME=value`)."""
    import yaml

    config = yaml.safe_load(BACKEND_CLOUDBUILD.read_text(encoding="utf-8"))
    for step in config.get("steps") or []:
        if step.get("id") == "deploy-backend":
            return list(step.get("env") or [])
    raise AssertionError("no deploy-backend step")


def _yaml_substitution_defaults() -> dict[str, str]:
    """The declared `substitutions:` defaults.

    Cloud Build applies these whenever a lane does not override, so seeding the run
    with them reproduces a real deploy rather than an all-empty one -- and it is what
    supplies the numeric values the script's own preflights require.
    """
    text = BACKEND_CLOUDBUILD.read_text(encoding="utf-8")
    block = text.split("\nsubstitutions:\n", 1)[1].split("\noptions:", 1)[0]
    found: dict[str, str] = {}
    for line in block.splitlines():
        match = re.match(r'^  (_[A-Z0-9_]+):\s*"?([^"#]*?)"?\s*$', line)
        if match:
            found[match.group(1)] = match.group(2)
    return found


def _run(tmp_path: Path, **overrides: str) -> list[str]:
    """Run the real deploy script with a stub gcloud; return the deploy argv."""
    # One directory per invocation: a couple of tests take both a fixture and a direct
    # run, and a shared argv file would append the second deploy onto the first.
    run_dir = tmp_path / f"run{len(list(tmp_path.iterdir()))}"
    bin_dir = run_dir / "bin"
    bin_dir.mkdir(parents=True)
    stub = bin_dir / "gcloud"
    stub.write_text(_GCLOUD_STUB, encoding="utf-8")
    stub.chmod(0o755)
    # The deploy script invokes python3, which can be older than pytest's interpreter on PATH.
    (bin_dir / "python3").symlink_to(sys.executable)

    image, encoded = _existing_release_environment()
    (run_dir / "pod-image-reference").write_text(image)
    (run_dir / "pod-release.b64").write_text(encoded)
    argv_file = run_dir / "argv.txt"
    env = {
        "PATH": f"{bin_dir}:{os.environ.get('PATH', '')}",
        "HOME": str(tmp_path),
        "PROJECT_ID": PROJECT,
        "DEPLOY_ARGV": str(argv_file),
        "HUSSH_BUILD_WORKSPACE": str(run_dir),
        "GCLOUD_CALLS": str(run_dir / "calls.txt"),
        "HUSSH_TEST_SERVICE_TRAFFIC": json.dumps(
            {"status": {"traffic": [{"revisionName": "consent-protocol-serving", "percent": 100}]}}
        ),
        "HUSSH_TEST_RELEASE_CONTAINERS": json.dumps({"spec": {"containers": [{"env": []}]}}),
    }
    # Everything the YAML hands over, at the YAML's own declared default -- which is
    # exactly what Cloud Build supplies when a lane does not override, so this run
    # reproduces a real deploy rather than an all-empty one. Anything the YAML passes
    # through but never defaults is empty, which is the honest state: append_optional_env
    # skips it and the runtime_settings default applies.
    # Reproduce Cloud Build's substitution: overrides ARE substitutions, and every
    # `${_X}` inside a step env value is expanded from them (a packed entry such as
    # _CLOUD_RUN_CAPACITY carries several substitutions in one value, so expanding the
    # value, not just naming it, is what keeps this run faithful to a real deploy).
    defaults = _yaml_substitution_defaults()
    if overrides.get("_DEPLOY_ENV", defaults.get("_DEPLOY_ENV")) == "production":
        defaults.update(
            {
                "_STRIPE_MODE": "live",
                "_STRIPE_CONNECT_MODE": "live",
                "_STRIPE_SECRET_KEY_SECRET": "STRIPE_SECRET_KEY",
                "_STRIPE_WEBHOOK_SECRET_SECRET": "STRIPE_WEBHOOK_SECRET",
                "_STRIPE_CONNECT_WEBHOOK_SECRET_SECRET": "STRIPE_CONNECT_WEBHOOK_SECRET",
            }
        )
    substitutions = {**defaults, **overrides}
    project = {
        "dev": "hushh-pda-dev",
        "uat": "hushh-pda-uat",
        "production": "hushh-pda",
    }[substitutions["_DEPLOY_ENV"]]
    env["PROJECT_ID"] = project

    def _expand(value: str) -> str:
        return re.sub(r"\$\{(_[A-Z0-9_]+)\}", lambda m: substitutions.get(m.group(1), ""), value)

    for entry in _yaml_env_entries():
        name, _, value = entry.partition("=")
        env.setdefault(name, _expand(value))
    env["_RUNTIME_SERVICE_ACCOUNT"] = f"consent-protocol-runtime@{project}.iam.gserviceaccount.com"
    env.update({k: v for k, v in overrides.items() if k not in env or k in substitutions})

    result = subprocess.run(  # noqa: S603 - fixed argv, no shell, hermetic stub PATH
        ["bash", str(BACKEND_DEPLOY_SCRIPT)],
        cwd=REPO_ROOT,
        env=env,
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert result.returncode == 0, f"script failed:\n{result.stdout}\n{result.stderr}"
    return argv_file.read_text(encoding="utf-8").splitlines()


def _env_vars(argv: list[str]) -> dict[str, str]:
    """Unpack `--set-env-vars=^|^A=1|B=2` into a dict."""
    flag = next(a for a in argv if a.startswith("--set-env-vars="))
    body = flag[len("--set-env-vars=") :]
    assert body.startswith("^|^"), f"unexpected delimiter syntax: {body[:16]}"
    out: dict[str, str] = {}
    for pair in body[3:].split("|"):
        key, _, value = pair.partition("=")
        out[key] = value
    return out


@pytest.mark.parametrize(
    ("requests", "payments", "expected"),
    [
        ("true", "false", "true"),
        ("false", "true", "false"),
        ("", "false", None),
    ],
)
def test_request_intake_flag_reaches_the_runtime_independently(
    tmp_path, requests, payments, expected
):
    values = _env_vars(
        _run(
            tmp_path,
            _DEPLOY_ENV="production",
            _PKM_ANSWER_REQUESTS_ENABLED=requests,
            _PKM_ANSWER_PAYMENTS_ENABLED=payments,
            _PKM_ANSWER_COMPOSER_ENABLED=payments,
        )
    )
    assert values.get("PKM_ANSWER_REQUESTS_ENABLED") == expected
    assert values["PKM_ANSWER_PAYMENTS_ENABLED"] == payments


def test_invalid_request_intake_flag_stops_before_deployment(tmp_path):
    with pytest.raises(AssertionError, match="_PKM_ANSWER_REQUESTS_ENABLED must be"):
        _run(tmp_path, _DEPLOY_ENV="production", _PKM_ANSWER_REQUESTS_ENABLED="invalid")
    assert not (tmp_path / "run0/argv.txt").exists()


@pytest.fixture
def dev(tmp_path):
    return _env_vars(_run(tmp_path, _DEPLOY_ENV="dev", _BUILD_POD_IMAGE="true"))


@pytest.fixture
def prod(tmp_path):
    return _env_vars(_run(tmp_path, _DEPLOY_ENV="production"))


# -- the block that did not exist -------------------------------------------------


@pytest.mark.parametrize(
    ("name", "value"),
    [
        # The surface itself. Without it every personal-agent route 404s.
        ("PERSONAL_AGENT_ENABLED", "true"),
        ("PERSONAL_AGENT_BACKEND", "gcp"),
        # Separately revocable on purpose: enabling the surface and enabling
        # automatic creation of BILLABLE compute are different decisions.
        ("PERSONAL_AGENT_AUTOPROVISION_ENABLED", "true"),
        # The difference between rendering a config and creating a service.
        ("HUSSH_GCP_BACKEND_LIVE", "true"),
        # A pod-ONLY key. Never the hub's -- with HMAC, verify implies forge.
        ("HUSSH_POD_SIGNING_KEY_SECRET", "HUSSH_POD_DEV_SIGNING_KEY"),
        # The pod actually runs Agent One.
        ("HUSSH_POD_TURN_ENABLED", "true"),
        # Dev owner-pilot enrollment; this does not enable Puppy inference by
        # itself, which still requires an owner-scoped grant at request time.
        ("HUSSH_TRUSTED_DEVICE_ENABLED", "true"),
        ("HUSSH_POD_FILES_ENABLED", "true"),
        ("HUSSH_POD_BROWSER_ENABLED", "false"),
    ],
)
def test_dev_carries_the_personal_agent_block(dev, name, value):
    assert dev.get(name) == value


@pytest.mark.parametrize("environment", ["dev", "uat", "production"])
def test_counterpart_reviewer_credentials_are_mounted_only_on_shared_dev(tmp_path, environment):
    argv = _run(tmp_path, _DEPLOY_ENV=environment)
    flag = next(value for value in argv if value.startswith("--set-secrets="))
    bindings = dict(pair.split("=", 1) for pair in flag.removeprefix("--set-secrets=").split(","))
    for name in ("REVIEWER_COUNTERPART_UID", "REVIEWER_COUNTERPART_VAULT_PASSPHRASE"):
        if environment == "dev":
            assert bindings[name] == name + ":latest"
        else:
            assert name not in bindings


def test_the_hub_is_the_only_member_that_may_invoke_a_pod(dev):
    """Non-targetability is the pod's security property. This names ONE caller, and
    `set_invoker_binding` independently refuses allUsers/allAuthenticatedUsers."""
    assert dev["HUSSH_POD_INVOKER_MEMBER"] == f"serviceAccount:{RUNTIME_SA}"


def test_the_invoker_member_is_never_a_bare_prefix(tmp_path):
    """An empty substitution would render the literal "serviceAccount:" -- non-empty
    enough to be SET, malformed enough to fail every setIamPolicy at provision time,
    in the one path nobody exercises locally. The script requires the SA anyway, so
    the guard is belt-and-braces; assert the shape rather than trusting that."""
    dev = _env_vars(_run(tmp_path, _DEPLOY_ENV="dev"))
    assert dev["HUSSH_POD_INVOKER_MEMBER"] != "serviceAccount:"
    assert dev["HUSSH_POD_INVOKER_MEMBER"].endswith(".iam.gserviceaccount.com")


@pytest.mark.parametrize(
    "name",
    [
        "PERSONAL_AGENT_ENABLED",
        "PERSONAL_AGENT_BACKEND",
        "PERSONAL_AGENT_AUTOPROVISION_ENABLED",
        "HUSSH_GCP_BACKEND_LIVE",
        "HUSSH_POD_SIGNING_KEY_SECRET",
        "HUSSH_POD_INVOKER_MEMBER",
        "HUSSH_POD_TURN_ENABLED",
        "HUSSH_TRUSTED_DEVICE_ENABLED",
        "HUSSH_POD_FILES_ENABLED",
        "HUSSH_POD_BROWSER_ENABLED",
    ],
)
def test_production_carries_none_of_it(prod, name):
    """Dev holds synthetic users. Every one of these is unset outside dev BY
    CONSTRUCTION -- empty value, append_optional_env skips, default applies -- so
    landing this file cannot change uat or production behaviour by one byte."""
    assert name not in prod


# -- the audience, and why there is no second variable for it ---------------------


def test_the_hub_learns_its_own_url_on_dev(dev):
    """A pod mints its ID token audience-bound to this exact string."""
    assert dev["HUSSH_HUB_BASE_URL"] == HUB_URL


def test_no_separate_audience_variable_is_ever_set(dev, prod):
    """POD_HUB_EXPECTED_AUDIENCE falls back to HUSSH_HUB_BASE_URL in runtime_settings.

    Two independently-configured copies of one address is a silent divergence: change
    the hub URL, forget the audience, and every pod->hub call 401s with nothing in
    either log saying why. One variable makes that unrepresentable."""
    assert "POD_HUB_EXPECTED_AUDIENCE" not in dev
    assert "POD_HUB_EXPECTED_AUDIENCE" not in prod


def test_the_expected_audience_matches_what_a_pod_actually_mints(dev):
    """The two halves of the check, resolved through the real functions rather than
    compared as strings here. `hub_base_url` is what the pod sends as `aud`;
    `pod_hub_expected_audience` is what the hub demands. They must agree."""
    from hushh_mcp.runtime_settings import pod_hub_expected_audience
    from hushh_mcp.services.pod_hub_client import hub_base_url

    previous = os.environ.get("HUSSH_HUB_BASE_URL")
    os.environ["HUSSH_HUB_BASE_URL"] = dev["HUSSH_HUB_BASE_URL"]
    try:
        assert pod_hub_expected_audience() == hub_base_url()
    finally:
        if previous is None:
            os.environ.pop("HUSSH_HUB_BASE_URL", None)
        else:
            os.environ["HUSSH_HUB_BASE_URL"] = previous


# -- G5: the background task that outlives its request ----------------------------


@pytest.mark.parametrize("environment", ["dev", "uat", "production"])
def test_shared_backend_allocates_cpu_outside_requests(tmp_path, environment):
    """Keep frozen main's warmup/background CPU contract in the extracted deployer.

    This script owns the shared backend; owner pods keep their selected policy.
    """
    assert "--no-cpu-throttling" in _run(tmp_path, _DEPLOY_ENV=environment)


def test_retired_revisions_still_do_not_pin_database_pools(dev, tmp_path):
    """CPU allocation and revision min-instances are different levers, and only the
    first one was the fix. Revision min stays 0 so no-traffic revisions release their
    warm pools; the SERVICE-level min keeps the serving revision warm."""
    argv = _run(tmp_path, _DEPLOY_ENV="dev")
    assert "--min-instances=0" in argv


@pytest.mark.parametrize(
    "reference,release",
    [
        (None, "e30="),
        ("mutable:tag", "e30="),
        ("us-central1-docker.pkg.dev/synthetic/pods/one@sha256:" + "a" * 64, None),
    ],
)
def test_missing_or_mutable_pod_artifacts_refuse_deployment(tmp_path, reference, release):
    for name, value in (("pod-image-reference", reference), ("pod-release.b64", release)):
        if value is not None:
            (tmp_path / name).write_text(value)
    result = subprocess.run(  # noqa: S603 - fixed shell program, paths passed as arguments
        [
            "bash",
            "-euc",
            'source "$1"; read_pod_release_artifacts "$2"',
            "artifact-check",
            str(REPO_ROOT / "scripts/deploy/pod-release-env.sh"),
            str(tmp_path),
        ],
        capture_output=True,
        text=True,
        timeout=5,
    )
    assert result.returncode != 0
    assert "refusing" in result.stderr


def _existing_release_environment():
    image = "gcr.io/hushh-pda-dev/consent-protocol-pod@sha256:" + "b" * 64
    release = {
        "schemaVersion": 1,
        "descriptor": {
            "version": "2026.10-dev.12",
            "summary": "Synthetic release",
            "notes": {"improvements": [], "fixes": [], "security": []},
            "channel": "dev",
            "supportedUpgradeDigests": [],
        },
        "image": image,
        "sourceRevision": "c" * 40,
        "releasedAt": "2026-01-01T00:00:00Z",
        "publisher": {"environment": "dev", "workflow": "deploy-dev", "runId": "123"},
    }
    encoded = base64.b64encode(json.dumps(release).encode()).decode()
    return image, encoded


@pytest.mark.parametrize("qualified", [False, True])
def test_application_only_deploy_preserves_serving_pod_offer_without_reissuing_it(
    tmp_path, qualified, monkeypatch
):
    image, encoded = _existing_release_environment()
    if qualified:
        from tests.helpers.pod_browser_capability import browser_capability_fixture

        monkeypatch.setenv("APP_FRONTEND_ORIGIN", "https://dev.one.hussh.ai")
        _, image, _, _, release = browser_capability_fixture()
        encoded = base64.b64encode(json.dumps(release).encode()).decode()
    containers = json.dumps(
        {
            "spec": {
                "containers": [
                    {
                        "env": [
                            {"name": "HUSSH_ONE_POD_IMAGE", "value": image},
                            {"name": "HUSSH_ONE_POD_RELEASE_B64", "value": encoded},
                            {"name": "PRIVATE_UNRELATED_VALUE", "value": "must-not-be-copied"},
                        ]
                    }
                ]
            }
        }
    )
    actual = _env_vars(
        _run(
            tmp_path,
            _DEPLOY_ENV="dev",
            _BUILD_POD_IMAGE="false",
            HUSSH_TEST_RELEASE_CONTAINERS=containers,
        )
    )
    assert actual["HUSSH_ONE_POD_IMAGE"] == image
    assert actual["HUSSH_ONE_POD_RELEASE_B64"] == encoded
    assert actual["HUSSH_POD_BROWSER_ENABLED"] == str(qualified).lower()
    assert "PRIVATE_UNRELATED_VALUE" not in actual


@pytest.mark.parametrize("failure", ["digest", "channel", "half_pair", "read", "split"])
def test_unverifiable_existing_pod_offer_stops_deployment(tmp_path, failure):
    image, encoded = _existing_release_environment()
    release = json.loads(base64.b64decode(encoded))
    if failure == "digest":
        release["image"] = image.replace("b" * 64, "d" * 64)
    if failure == "channel":
        release["descriptor"]["channel"] = "stable"
        release["publisher"] = {
            "environment": "production",
            "workflow": "deploy-production",
            "runId": "123",
        }
    encoded = base64.b64encode(json.dumps(release).encode()).decode()
    entries = [{"name": "HUSSH_ONE_POD_IMAGE", "value": image}]
    if failure != "half_pair":
        entries.append({"name": "HUSSH_ONE_POD_RELEASE_B64", "value": encoded})
    overrides = {
        "_DEPLOY_ENV": "dev",
        "_BUILD_POD_IMAGE": "false",
        "HUSSH_TEST_RELEASE_CONTAINERS": json.dumps({"spec": {"containers": [{"env": entries}]}}),
    }
    if failure == "read":
        overrides["HUSSH_TEST_RELEASE_READ_FAIL"] = "true"
    if failure == "split":
        overrides["HUSSH_TEST_SERVICE_TRAFFIC"] = json.dumps(
            {
                "status": {
                    "traffic": [
                        {"revisionName": "first", "percent": 50},
                        {"revisionName": "second", "percent": 50},
                    ]
                }
            }
        )
    with pytest.raises(AssertionError, match="refusing deployment"):
        _run(tmp_path, **overrides)


@pytest.mark.parametrize(
    "environment,build", [("dev", "true"), ("uat", "false"), ("production", "false")]
)
def test_new_build_and_other_environments_do_not_inherit_dev_offer(tmp_path, environment, build):
    values = _env_vars(
        _run(
            tmp_path,
            _DEPLOY_ENV=environment,
            _BUILD_POD_IMAGE=build,
            HUSSH_TEST_RELEASE_READ_FAIL="true",
        )
    )
    if environment == "dev":
        assert values["HUSSH_ONE_POD_RELEASE_B64"] == _existing_release_environment()[1]
    else:
        assert "HUSSH_ONE_POD_RELEASE_B64" not in values
