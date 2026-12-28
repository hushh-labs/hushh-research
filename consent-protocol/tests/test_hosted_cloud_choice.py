"""The third door: a person may choose to have hussh host their pod.

Before this, BYOC was the only way through onboarding. `deployment_target='gcp'`
was a legal value in the schema (migration 906) with **no writer anywhere** — so
"where does this person's agent live" had two answers in the type system and one
in reality, and someone who arrived with a Google account and nothing else could
not finish setup at all.

Three things are asserted here:

  1. the writer records the hosted choice and CLEARS the user-cloud coordinates,
     so no row is left in a half-state the schema calls illegal;
  2. the route satisfies the same setup marker the BYOC door does, through the
     same helper, so onboarding cannot get stuck on a step already completed;
  3. the dev deploy lane actually emits the flags this tier needs, and no other
     lane gains any of them — executed, not read.
"""

from __future__ import annotations

import re
import subprocess

import pytest

from hushh_mcp.services.user_cloud_service import user_cloud_from_row


class _FakeResponse:
    def __init__(self, data):
        self.data = data


class _FakeDb:
    def __init__(self, store: dict):
        self._store = store

    def execute_raw(self, query, params):
        self._store["query"] = query
        self._store["params"] = params
        return _FakeResponse([{"user_id": "u1"}] if self._store.get("rows", 1) else [])


_OBSERVED = {"user_id": "u1", "hushh_id": "ha1_test", "status": "pending"}


def _repo(store: dict):
    from hushh_mcp.services.personal_agent_registry_repo import PersonalAgentRegistryRepo

    repo = PersonalAgentRegistryRepo()
    repo._db = lambda: _FakeDb(store)  # type: ignore[method-assign]
    return repo


# --------------------------------------------------------------------------- #
# 1. The writer
# --------------------------------------------------------------------------- #


async def test_the_hosted_choice_is_recorded():
    store: dict = {}
    wrote = await _repo(store).set_hosted_cloud(
        user_id="u1", deployment_target="gcp", expected_row=_OBSERVED
    )

    assert wrote is True
    assert store["params"]["target"] == "gcp"
    assert store["params"]["owner"] == "u1"
    assert store["params"]["hushh_id"] == "ha1_test"


async def test_the_hosted_choice_clears_the_user_cloud_coordinates():
    """A hosted row carrying a project is a half-state the schema calls illegal.

    It would also read as "authorized in a project this pod never ran in" to any
    later migration, which is precisely the stale-proof failure the authorization
    column was split out to prevent.
    """
    store: dict = {}
    await _repo(store).set_hosted_cloud(
        user_id="u1", deployment_target="gcp", expected_row=_OBSERVED
    )

    query = store["query"]
    for column in (
        "user_cloud_project",
        "user_cloud_region",
        "user_cloud_bootstrap_sa",
        "user_cloud_authorized_at",
    ):
        assert f"{column}=NULL" in query, f"{column} survived the switch to hosted"


async def test_the_credential_axis_is_left_alone():
    """Where the pod runs and which credential reaches a model are separate
    choices. The AI step owns the second one; this route must not answer it."""
    store: dict = {}
    await _repo(store).set_hosted_cloud(
        user_id="u1", deployment_target="gcp", expected_row=_OBSERVED
    )

    assert store["params"]["model"] is None
    assert "COALESCE(:model,current.model_credential_mode)" in store["query"]


async def test_no_row_means_no_write():
    store: dict = {"rows": 0}
    assert (
        await _repo(store).set_hosted_cloud(
            user_id="u1", deployment_target="gcp", expected_row=_OBSERVED
        )
        is False
    )


async def test_a_blank_user_id_is_refused_before_touching_the_database():
    store: dict = {}
    assert (
        await _repo(store).set_hosted_cloud(
            user_id="  ", deployment_target="gcp", expected_row=_OBSERVED
        )
        is False
    )
    assert "query" not in store


# --------------------------------------------------------------------------- #
# 2. The three states are distinguishable
# --------------------------------------------------------------------------- #


@pytest.mark.parametrize(
    ("target", "hosted", "user_owned"),
    [
        ("gcp", True, False),
        ("user_gcp", False, True),
        (None, False, False),
        ("", False, False),
    ],
)
def test_chosen_hussh_is_not_the_same_as_not_yet_asked(target, hosted, user_owned):
    """`not is_user_owned` would collapse "I chose hussh" into "I have not been
    asked yet". The first is a finished decision, the second is a pending step in
    onboarding, and the choice exists precisely to end that ambiguity."""
    cloud = user_cloud_from_row({"deployment_target": target})

    assert cloud is not None
    assert cloud.is_hosted is hosted
    assert cloud.is_user_owned is user_owned


def test_a_hosted_row_never_blocks_provisioning():
    """`blocks_provisioning` exists for a person who NAMED a cloud hushh cannot
    yet reach. There is nothing to authorize on the hosted tier, so a hosted row
    must never be able to wedge onboarding waiting for a grant that will never
    be run."""
    cloud = user_cloud_from_row({"deployment_target": "gcp"})

    assert cloud is not None
    assert cloud.blocks_provisioning is False


# --------------------------------------------------------------------------- #
# 3. The route writes the marker BOTH doors gate on
# --------------------------------------------------------------------------- #


async def test_the_hosted_door_writes_the_same_setup_marker(monkeypatch):
    """The setup hub gates on one `cloud` capability marker.

    If the hosted door did not write it, choosing "host it with hussh" would
    leave onboarding stuck on a step the person had just completed — and the
    obvious fix (a second gating rule in the frontend) is one that can drift
    from this one.
    """
    from api.routes.one import runtime as runtime_routes
    from tests.helpers.hosted_pilot_selection import selection_runtime

    marked: list[str] = []

    async def _fake_marker(user_id: str) -> None:
        marked.append(user_id)

    async def _fake_set_hosted_cloud(**kwargs):
        return True

    monkeypatch.setattr(runtime_routes, "_write_cloud_setup_marker", _fake_marker)
    database = selection_runtime(monkeypatch)

    class _Repo:
        _db = staticmethod(lambda: database)
        set_hosted_cloud = staticmethod(_fake_set_hosted_cloud)

    monkeypatch.setattr(
        "hushh_mcp.services.personal_agent_registry_repo.PersonalAgentRegistryRepo",
        _Repo,
    )

    response = await runtime_routes.select_hosted_cloud.__wrapped__(  # type: ignore[attr-defined]
        request=None, firebase_uid="u1"
    )

    assert marked == ["u1"]
    assert response.deploymentTarget == "gcp"
    assert response.migratable is True


async def test_the_hosted_door_makes_the_claim_the_tier_actually_earns(monkeypatch):
    """Managed isolation does not claim infrastructure-operator blindness."""
    from api.routes.one import runtime as runtime_routes
    from tests.helpers.hosted_pilot_selection import selection_runtime

    async def _noop(user_id: str) -> None:
        return None

    monkeypatch.setattr(runtime_routes, "_write_cloud_setup_marker", _noop)
    database = selection_runtime(monkeypatch)

    class _Repo:
        _db = staticmethod(lambda: database)

        @staticmethod
        async def set_hosted_cloud(**kwargs):
            return True

    monkeypatch.setattr(
        "hushh_mcp.services.personal_agent_registry_repo.PersonalAgentRegistryRepo",
        _Repo,
    )

    response = await runtime_routes.select_hosted_cloud.__wrapped__(  # type: ignore[attr-defined]
        request=None, firebase_uid="u1"
    )

    assurance = response.assurance.lower()
    assert "isolated managed hosting" in assurance
    assert "administers" in assurance
    assert "does not read" not in assurance
    assert "cannot read" not in assurance


async def test_disabled_hosted_tier_refuses_direct_server_selection(monkeypatch):
    from fastapi import HTTPException

    from api.routes.one import runtime as runtime_routes
    from hushh_mcp.services import hosted_tier_guard

    async def _must_not_write(**_kwargs):
        raise AssertionError("hosted selection wrote a pod assignment while disabled")

    class _Repo:
        set_hosted_cloud = staticmethod(_must_not_write)

    monkeypatch.setattr(
        "hushh_mcp.services.personal_agent_registry_repo.PersonalAgentRegistryRepo",
        _Repo,
    )

    async def _refuse(*_args, **_kwargs):
        raise hosted_tier_guard.HostedTierNotPermittedError("disabled")

    monkeypatch.setattr(hosted_tier_guard, "require_hosted_pilot_selection", _refuse)

    with pytest.raises(HTTPException) as failure:
        await runtime_routes.select_hosted_cloud.__wrapped__(  # type: ignore[attr-defined]
            request=None, firebase_uid="u1"
        )

    assert failure.value.status_code == 404
    assert failure.value.detail["code"] == "HOSTED_PODS_UNAVAILABLE"


# --------------------------------------------------------------------------- #
# 4. The lane contract, executed rather than read
# --------------------------------------------------------------------------- #

_NON_DEV_ENVS = ["uat", "prod", "production", "staging", "manual", ""]


def _run_personal_agent_block(deploy_env: str) -> dict[str, str]:
    """Execute the real deploy block and return the env vars it would set."""
    from tests._deploy_contract import backend_deploy_script

    script = backend_deploy_script()
    start = script.index('personal_agent_enabled=""')
    end = script.index('append_optional_env "CONSENT_AUDIT_CHAIN_ENABLED"')
    slice_ = script[start : script.index("\n", end) + 1]

    # Cloud Build expands ${_FOO} textually before bash sees it; reproduce that.
    slice_ = (
        slice_.replace("${_DEPLOY_ENV}", deploy_env)
        .replace("${_RUNTIME_SERVICE_ACCOUNT}", "runtime@example.iam.gserviceaccount.com")
        .replace("${PROJECT_ID}", "hushh-pda-test")
    )
    # The Ed25519 block probes Secret Manager; stub gcloud so the slice is hermetic.
    preamble = (
        "env_vars=()\n"
        "gcloud() { return 1; }\n"
        "append_optional_env() {\n"
        '  local env_name="$1"\n'
        '  local env_value="$2"\n'
        '  if [[ -n "${env_value}" ]]; then\n'
        '    env_vars+=("${env_name}=${env_value}")\n'
        "  fi\n"
        "}\n"
        "append_optional_secret() { :; }\n"
    )
    result = subprocess.run(  # noqa: S603 - fixed argv, no shell=True, test-local input
        ["bash", "-c", preamble + slice_ + '\nprintf "%s\\n" "${env_vars[@]}"'],  # noqa: S607
        text=True,
        capture_output=True,
        check=True,
    )
    return dict(line.split("=", 1) for line in result.stdout.splitlines() if line)


def test_the_dev_lane_opts_into_the_hosted_tier_and_aims_it():
    """Both halves, because the guard requires both.

    The opt-in alone would refuse: `hosted_tier_guard` also demands a named
    hosting project, so that a fleet is never created in whatever project the
    hub's credentials happen to point at.
    """
    emitted = _run_personal_agent_block("dev")

    assert emitted["HUSSH_HOSTED_POD_TIER_ENABLED"] == "true"
    assert emitted["HUSSH_POD_PROJECT"] == "hushh-pda-test"


def test_the_dev_lane_turns_on_what_was_built_and_never_enabled():
    """The read doors and the consent audit chain both shipped complete, guarded,
    and switched on in no lane at all — which is indistinguishable from not having
    been built, from the outside."""
    emitted = _run_personal_agent_block("dev")

    assert emitted["POD_DATA_DOOR_ENABLED"] == "true"
    assert emitted["CONSENT_AUDIT_CHAIN_ENABLED"] == "true"
    # The two closed this session: the pod grounds itself from its own index,
    # and recovers a durable identity instead of minting one every boot.
    assert emitted["POD_LOCAL_PKM_ENABLED"] == "true"
    assert emitted["POD_DURABLE_IDENTITY_ENABLED"] == "true"


@pytest.mark.parametrize("deploy_env", _NON_DEV_ENVS)
def test_no_other_lane_gains_any_of_them(deploy_env: str):
    """Empty values are skipped by `append_optional_env`, so uat, production and a
    container that lost its configuration are byte-identical to before."""
    names = set(_run_personal_agent_block(deploy_env))

    for flag in (
        "HUSSH_HOSTED_POD_TIER_ENABLED",
        "HUSSH_POD_PROJECT",
        "POD_DATA_DOOR_ENABLED",
        "CONSENT_AUDIT_CHAIN_ENABLED",
        "POD_LOCAL_PKM_ENABLED",
        "POD_DURABLE_IDENTITY_ENABLED",
    ):
        assert flag not in names, f"{flag} leaked into the {deploy_env or 'unset'} lane"


def test_the_hosted_flag_is_not_the_simulation_flag():
    """Read from the script itself: the two flags must stay separate names.

    Coupling them again would mean a lane that hosts pods also runs the reviewer
    phone-verification bypass, which is the exact defect the split removed.
    """
    from tests._deploy_contract import backend_deploy_script

    script = backend_deploy_script()
    hosted = re.search(r'append_optional_env "HUSSH_HOSTED_POD_TIER_ENABLED" "\$\{(\w+)\}"', script)
    simulation = re.search(
        r'append_optional_env "HUSHH_DEV_SIMULATION_ENABLED" "\$\{(\w+)\}"', script
    )

    assert hosted and simulation
    assert hosted.group(1) != simulation.group(1)


@pytest.mark.parametrize("qualified", [True, False])
async def test_missing_record_bootstraps_only_admitted_cohort_owner(monkeypatch, qualified):
    from fastapi import HTTPException

    from api.routes.one import runtime as routes
    from tests.helpers.hosted_pilot_selection import selection_runtime

    db = selection_runtime(monkeypatch)
    db.row = None
    calls = []

    class Repo:
        _db = staticmethod(lambda: db)

        async def set_hosted_cloud(self, **kwargs):
            calls.append("hosting")
            assert db.row is not None
            return True

    async def reserve(owner):
        calls.append("phone")
        db.row = {"user_id": owner, "hushh_id": "ha1_test", "status": "pending"}
        return True

    async def marker(owner):
        calls.append("marker")

    monkeypatch.setattr(
        "hushh_mcp.services.personal_agent_registry_repo.PersonalAgentRegistryRepo", Repo
    )
    monkeypatch.setattr(routes, "_reserve_pending_agent_record", reserve)
    monkeypatch.setattr(routes, "_write_cloud_setup_marker", marker)
    if qualified:
        result = await routes.select_hosted_cloud.__wrapped__(request=None, firebase_uid="u1")
        assert result.deploymentTarget == "gcp"
        assert calls == ["phone", "hosting", "marker"]
    else:
        with pytest.raises(HTTPException) as error:
            await routes.select_hosted_cloud.__wrapped__(request=None, firebase_uid="other")
        assert error.value.status_code == 404
        assert calls == []


@pytest.mark.parametrize("drift", ["none", "byoc", "phase"])
def test_hosted_choice_preserves_concurrent_assignment_and_provision(monkeypatch, drift):
    from tests.helpers.hosted_pilot_selection import prove_selection_cas
    from tests.pkm_conformance.postgres_harness import database_available

    if not database_available():
        pytest.skip("local PostgreSQL unavailable")
    prove_selection_cas(monkeypatch, drift)


async def test_existing_row_cas_drift_never_reserves_again_or_marks_setup(monkeypatch):
    from fastapi import HTTPException

    from api.routes.one import runtime as routes
    from tests.helpers.hosted_pilot_selection import selection_runtime

    db = selection_runtime(monkeypatch)
    calls = []

    class Repo:
        _db = staticmethod(lambda: db)

        async def set_hosted_cloud(self, **kwargs):
            assert kwargs["expected_row"] == db.row
            calls.append("cas")
            return False

    async def forbidden(*args):
        raise AssertionError("CAS drift must not reserve or publish setup")

    monkeypatch.setattr(
        "hushh_mcp.services.personal_agent_registry_repo.PersonalAgentRegistryRepo", Repo
    )
    monkeypatch.setattr(routes, "_reserve_pending_agent_record", forbidden)
    monkeypatch.setattr(routes, "_write_cloud_setup_marker", forbidden)
    with pytest.raises(HTTPException) as error:
        await routes.select_hosted_cloud.__wrapped__(request=None, firebase_uid="u1")
    assert error.value.status_code == 409
    assert error.value.detail["code"] == "HOSTING_SELECTION_CHANGED"
    assert calls == ["cas"]
