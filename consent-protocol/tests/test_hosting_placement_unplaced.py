"""A person with no Private Pod placement resolves to `unplaced`.

Legacy Shared Hosting is retired: accounts without an active Private Pod or
in-progress BYOC setup job resolve to `unplaced` until pooled Confidential
Sandbox cutover or BYOC placement completes.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

import pytest
from fastapi import HTTPException

from api.routes.one import runtime, runtime_placement
from hushh_mcp.services import byoc_setup_intent
from hushh_mcp.services import personal_agent_hosting as hosting
from hushh_mcp.services.personal_agent_hosting import resolve_hosting_mode

pytestmark = pytest.mark.usefixtures("legacy_shared_files_absent")


DETACHED_AT = "2026-10-06T10:00:00Z"
BEFORE = datetime(2026, 10, 6, 9, 0, tzinfo=timezone.utc)
AFTER = datetime(2026, 10, 6, 11, 0, tzinfo=timezone.utc)


def _detached(at: str | None = DETACHED_AT) -> dict:
    placement: dict = {"user_cloud_project": "owner-project"}
    if at is not None:
        placement["detachedAt"] = at
    return {
        "status": "unprovisioned",
        "deployment_target": None,
        "backend_metadata": {"detachedPlacements": [placement]},
    }


NOW = AFTER + timedelta(minutes=5)


def _mode(row=None, job=None, now=NOW) -> str:
    return resolve_hosting_mode(
        row=row,
        registry_read_ok=True,
        setup_job=job,
        setup_job_read_ok=True,
        now=now,
    )


# -- the mode matrix -------------------------------------------------------------


def test_no_placement_is_unplaced_never_shared():
    assert _mode() == "unplaced"


def test_detach_makes_the_person_unplaced():
    assert _mode(row=_detached()) == "unplaced"


@pytest.mark.parametrize("status", ["unprovisioned", "reaped"])
@pytest.mark.parametrize(
    "residue",
    [
        {"backend": "gcp"},
        {"external_agent_id": "existing-service"},
        {"pod_key_id": "existing-pod"},
        {"pod_pubkey": "public-key"},
        {"pod_signing_key_id": "existing-signing-key"},
        {"user_cloud_project": "owner-project"},
        {"user_cloud_subscription_id": "owner-subscription"},
        {"a2a_route": "https://unresolved.example/owner"},
        {"backend_metadata": {"url": "https://unresolved.example"}},
        {"backend_metadata": {"provisionAttempt": {"phase": "provisioned"}}},
        {"backend_metadata": {"upgradeLease": {"operation": "unfinished"}}},
        {"backend_metadata": {"erasure": {"phase": "retained"}}},
    ],
)
def test_unresolved_placement_offers_no_new_choice(status, residue):
    row = {"status": status, "deployment_target": None, **residue}
    assert _mode(row=row) == "unknown"


@pytest.mark.parametrize("changed_field", ["a2a_route", "user_id", "hushh_id"])
def test_detached_identity_route_remains_usable_without_restoring_pod_authority(changed_field):
    row = _detached()
    identity = {
        "user_id": "owner",
        "hushh_id": "ha1_owner",
        "a2a_route": "https://a2a.example/owner",
    }
    row.update(identity)
    row["backend_metadata"]["detachedPlacements"][0].update(identity)
    assert _mode(row=row) == "unplaced"
    row[changed_field] = "someone-else"
    assert _mode(row=row) == "unknown"


def test_a_detach_without_a_readable_time_remains_unplaced():
    assert _mode(row=_detached(at=None)) == "unplaced"


@pytest.mark.parametrize(
    "metadata", ["damaged", {"detachedPlacements": "damaged"}, {"detachedPlacements": [None]}]
)
def test_malformed_detach_history_fails_closed_to_unknown(metadata):
    row = {"status": "unprovisioned", "backend_metadata": metadata}
    assert _mode(row=row) == "unknown"
    assert _mode(row={"status": "unprovisioned", "backend_metadata": {}}) == "unplaced"


def test_a_begun_setup_is_pending():
    intent = {"status": "pending", "stage": "consent_pending", "created_at": AFTER}
    assert _mode(job=intent) == "pending"


def _intent(touched, **extra) -> dict:
    return {"status": "pending", "stage": "consent_pending", "updated_at": touched, **extra}


def test_an_abandoned_begin_returns_to_unplaced():
    later = AFTER + hosting.INTENT_EXPIRES_AFTER + timedelta(minutes=1)
    assert _mode(job=_intent(AFTER), now=later) == "unplaced"


@pytest.mark.parametrize(
    "job",
    [
        _intent(AFTER, project_id="owner-project"),  # a real job owns a project
        _intent(None),  # an unreadable time stays pending
        {"status": "running", "stage": "consent_pending", "updated_at": AFTER},
        {"status": "pending", "stage": "settling_grant", "updated_at": AFTER},
    ],
)
def test_only_an_untouched_intent_ever_expires(job):
    later = AFTER + hosting.INTENT_EXPIRES_AFTER + timedelta(minutes=1)
    assert _mode(job=job, now=later) == "pending"


def test_a_job_created_before_the_detach_is_history_and_the_person_is_unplaced():
    old_job = {"status": "recorded", "stage": "proving", "created_at": BEFORE}
    assert _mode(row=_detached(), job=old_job) == "unplaced"


def test_a_job_created_after_the_detach_is_current():
    new_job = {"status": "failed", "stage": "settling_grant", "created_at": AFTER}
    assert _mode(row=_detached(), job=new_job) == "pending"


def test_a_job_in_the_same_second_as_the_detach_reads_as_before_it():
    same_second = datetime(2026, 10, 6, 10, 0, 0, 400_000, tzinfo=timezone.utc)
    job = {"status": "failed", "stage": "settling_grant", "created_at": same_second}
    assert _mode(row=_detached(), job=job) == "unplaced"


async def test_observed_mode_resolves_unplaced_and_byoc_without_shared_choice_table(monkeypatch):
    class _Jobs:
        async def get(self, _user_id):
            return None

    monkeypatch.setattr("hushh_mcp.services.byoc_setup_job_service.ByocSetupJobRepo", _Jobs)

    unplaced = await hosting.resolve_observed_hosting_mode(
        user_id="u1", row=None, registry_read_ok=True
    )
    byoc = await hosting.resolve_observed_hosting_mode(
        user_id="u2", row={"deployment_target": "user_gcp"}, registry_read_ok=True
    )
    assert (unplaced, byoc) == ("unplaced", "byoc")
    assert not hasattr(runtime_placement, "select_shared")


# -- a begun own-cloud setup is recorded before the sign-in -----------------------


class _Raw:
    def __init__(self, data=None, fail: bool = False):
        self.calls: list[tuple[str, dict]] = []
        self._data = data if data is not None else [{"job_id": "j"}]
        self._fail = fail

    def execute_raw(self, sql, params):
        self.calls.append((sql, params))
        if self._fail:
            raise RuntimeError("db down")

        class _R:
            data = self._data

        return _R()


async def test_an_intent_names_the_project_only_inside_its_stage_entry():
    client = _Raw()
    assert await byoc_setup_intent.record_intent(
        "u1", provider="gcp", project="owner-project", client=client
    )
    sql, params = client.calls[0]
    assert "VALUES (:owner, :job, '', 'pending', 'consent_pending'" in sql
    # Only an earlier untouched intent is refreshed; a real job row is never replaced.
    assert "WHERE byoc_setup_jobs.stage = 'consent_pending'" in sql
    assert "owner-project" in params["stages"] and params["owner"] == "u1"


async def test_an_intent_write_failure_is_reported_to_the_begin_route():
    assert (
        await byoc_setup_intent.record_intent("u1", provider="azure", client=_Raw(fail=True))
        is False
    )


@pytest.mark.parametrize("mode", ["unplaced", "unknown", "pending"])
async def test_google_begin_needs_durable_pending_authority_before_publishing_url(
    monkeypatch, mode
):
    monkeypatch.setenv("PERSONAL_AGENT_ENABLED", "true")
    from hushh_mcp.services import byoc_oauth_authorizer as oauth

    async def unassigned(_owner):
        return None

    async def failed_intent(*_args, **_kwargs):
        return False

    async def observed_mode(_owner):
        return mode

    monkeypatch.setattr(runtime, "_require_unassigned_byoc", unassigned)
    monkeypatch.setattr(oauth, "begin", lambda *_args, **_kwargs: "https://consent/owner-project")
    monkeypatch.setattr(byoc_setup_intent, "record_intent", failed_intent)
    monkeypatch.setattr(hosting, "get_owner_hosting_mode", observed_mode)
    kwargs = dict(
        request=None,
        body=runtime.ByocAuthorizeBeginRequest(projectId="owner-project"),
        firebase_uid="u1",
    )
    if mode == "pending":
        assert (
            await runtime.begin_byoc_authorize.__wrapped__(**kwargs)
        ).authUrl == "https://consent/owner-project"
    else:
        with pytest.raises(HTTPException) as exc:
            await runtime.begin_byoc_authorize.__wrapped__(**kwargs)
        assert exc.value.status_code == 503
        assert exc.value.detail["code"] == "BYOC_SETUP_UNRECORDED"


async def test_only_an_untouched_intent_is_ever_cleared():
    client = _Raw()
    assert await byoc_setup_intent.clear_intent("u1", client=client)
    sql = client.calls[0][0]
    for guard in ("stage = 'consent_pending'", "status = 'pending'", "project_id = ''"):
        assert guard in sql
    assert "authorization_attempts = '{}'::jsonb" in sql


async def test_google_begin_records_the_intent_after_the_url_is_built(monkeypatch):
    monkeypatch.setenv("PERSONAL_AGENT_ENABLED", "true")
    from hushh_mcp.services import byoc_oauth_authorizer as oauth

    recorded: list[tuple] = []

    async def _record(user_id, *, provider, project=""):
        recorded.append((user_id, provider, project))
        return True

    async def _unassigned(_user_id):
        return None

    monkeypatch.setattr(oauth, "begin", lambda uid, project, **_: f"https://consent/{project}")
    monkeypatch.setattr(byoc_setup_intent, "record_intent", _record)
    monkeypatch.setattr(runtime, "_require_unassigned_byoc", _unassigned)
    response = await runtime.begin_byoc_authorize.__wrapped__(  # type: ignore[attr-defined]
        request=None,
        body=runtime.ByocAuthorizeBeginRequest(projectId="owner-project-1"),
        firebase_uid="u1",
    )
    assert response.authUrl == "https://consent/owner-project-1"
    assert recorded == [("u1", "gcp", "owner-project-1")]


def test_setup_status_reports_the_intent_project_and_the_attach_blocker():
    row = {
        "status": "pending",
        "stage": "consent_pending",
        "project_id": "",
        "job_id": "j1",
        "stages": [{"stage": "consent_pending", "provider": "gcp", "project": "owner-project"}],
    }
    fields = runtime_placement.setup_status_fields(row)
    assert fields["projectId"] == "owner-project"
    assert fields["attachBlocked"] is None

    blocked = [{"stage": "proving"}, {"stage": "attach_blocked", "code": "PHONE_NOT_VERIFIED"}]
    assert runtime_placement.attach_blocked(blocked) == "PHONE_NOT_VERIFIED"
    assert runtime_placement.attach_blocked([*blocked, {"stage": "attach_started"}]) is None


def test_the_intent_window_is_fresh_after_a_late_detach():
    """An intent created after a detach counts; one created before it is history."""
    late = {
        "status": "pending",
        "stage": "consent_pending",
        "created_at": AFTER + timedelta(minutes=1),
    }
    assert _mode(row=_detached(), job=late) == "pending"
