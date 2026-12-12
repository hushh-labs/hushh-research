from __future__ import annotations

import pytest
from psycopg2.errors import UndefinedTable

from api.routes.one import personal_agent, runtime
from db.db_client import DatabaseExecutionError, QueryResult
from hushh_mcp.services.personal_agent_hosting import resolve_hosting_mode
from hushh_mcp.services.placement_observation import read_optional_placement


@pytest.mark.parametrize("catalog", [[{"present": True}], [], [{"present": 0}]])
async def test_optional_placement_never_treats_unconfirmed_absence_as_no_placement(catalog):
    class Registry:
        async def get(self, _user_id):
            raise DatabaseExecutionError(
                table_name="personal_agent_registry", operation="select", details="suppressed"
            ) from UndefinedTable()

        def _db(self):
            return self

        def execute_raw(self, _sql, params):
            assert params == {"relation": "public.personal_agent_registry"}
            return QueryResult(data=catalog)

    with pytest.raises(DatabaseExecutionError):
        await read_optional_placement(Registry(), "u1", table="personal_agent_registry")


async def test_optional_placement_preserves_unreadable_existing_store():
    class Registry:
        async def get(self, _user_id):
            raise DatabaseExecutionError(
                table_name="personal_agent_registry", operation="select", details="suppressed"
            )

        def _db(self):
            raise AssertionError("generic failures cannot establish absence")

    with pytest.raises(DatabaseExecutionError):
        await read_optional_placement(Registry(), "u1", table="personal_agent_registry")


@pytest.mark.parametrize(
    ("row", "job", "registry_ok", "job_ok", "expected"),
    [
        # No placement and no recorded choice: the chooser, never the hub runtime.
        (None, None, True, True, "unplaced"),
        ({"status": "unprovisioned"}, None, True, True, "unplaced"),
        (None, {"status": "pending", "stage": "consent_pending"}, True, True, "pending"),
        ({"deployment_target": "user_gcp"}, None, True, True, "byoc"),
        ({"deployment_target": "gcp"}, None, True, True, "hussh_pods"),
        ({"deployment_target": "user_gcp", "status": "connecting"}, None, True, True, "pending"),
        ({"deployment_target": "gcp", "status": "provisioning"}, None, True, True, "pending"),
        ({"status": "pending"}, None, True, True, "pending"),
        ({"status": "provisioning"}, None, True, True, "pending"),
        ({"status": "connecting"}, None, True, True, "pending"),
        (None, {"status": "running", "stage": "proving"}, True, True, "pending"),
        (
            None,
            {"status": "recorded", "stage": "awaiting_agent_record"},
            True,
            True,
            "pending",
        ),
        (None, None, False, True, "unknown"),
        (None, None, True, False, "unknown"),
        ({"status": "provisioned"}, None, True, True, "unknown"),
        ({"deployment_target": "future_target"}, None, True, True, "unknown"),
    ],
)
def test_hosting_mode_requires_confirmed_absence_and_never_defaults_to_shared(
    row, job, registry_ok, job_ok, expected
):
    assert (
        resolve_hosting_mode(
            row=row,
            registry_read_ok=registry_ok,
            setup_job=job,
            setup_job_read_ok=job_ok,
        )
        == expected
    )


async def test_personal_agent_status_reports_unplaced_after_empty_registry_and_job(monkeypatch):
    class _Registry:
        async def get(self, _user_id: str):
            return None

    class _Jobs:
        async def get(self, _user_id: str):
            return None

    monkeypatch.setattr(personal_agent, "personal_agent_enabled", lambda: True)
    monkeypatch.setattr(
        "hushh_mcp.services.byoc_setup_job_service.ByocSetupJobRepo", _Jobs, raising=False
    )

    result = await personal_agent.resolve_personal_agent_status(user_id="u1", registry=_Registry())

    assert result["state"] == "none"
    assert result["hostingMode"] == "unplaced"
    assert result["connectorCustody"] == "private_agent"


def test_shared_select_route_is_completely_removed():
    assert not hasattr(runtime, "select_shared_hosting")
    routes = {getattr(r, "path", "") for r in runtime.router.routes}
    assert "/shared/select" not in routes
    assert "/api/one/runtime/shared/select" not in routes


def _detached_row(project: str) -> dict:
    return {
        "status": "unprovisioned",
        "deployment_target": None,
        "backend_metadata": {"detachedPlacements": [{"user_cloud_project": project}]},
    }


def test_an_attached_job_for_a_detached_placement_is_history():
    """After a detach the old setup job must not trap the person in 'unknown'.

    A detach does not make the person Shared: they choose again.
    """
    mode = resolve_hosting_mode(
        row=_detached_row("owner-project"),
        registry_read_ok=True,
        setup_job={"stage": "attached", "project_id": "owner-project"},
        setup_job_read_ok=True,
    )
    assert mode == "unplaced"


@pytest.mark.parametrize(
    "setup_job",
    [
        {"stage": "attached", "project_id": "another-project"},
        {"stage": "applying_iam", "project_id": "owner-project"},
    ],
)
def test_a_job_that_is_not_the_detached_placement_still_counts(setup_job):
    mode = resolve_hosting_mode(
        row=_detached_row("owner-project"),
        registry_read_ok=True,
        setup_job=setup_job,
        setup_job_read_ok=True,
    )
    assert mode in {"unknown", "pending"}
