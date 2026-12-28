"""An agent's endpoint version keeps moving forward when its owner changes homes.

Live, 2026-10-05: the founder's agent moved from Google Cloud to Azure through a
detach. The detach kept the old endpoint record (Google URL, version 1) under
`detachedPlacements` and cleared the live one, so the Azure address was published
at version 1 too. A device pinned to {Google URL, version 1} refuses a different
URL at the same version, so the Mac's Puppy link could not follow the move.
"""

from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace

import pytest

from hushh_mcp.services.personal_agent_direct_admission import (
    _detached_endpoint_floor,
    _next_endpoint,
    record_endpoint,
)
from tests.pkm_conformance.postgres_harness import TempPostgres, find_pg_bin
from tests.test_byoc_setup_job_azure_admission_postgres import (
    HUSHH_ID,
    OWNER,
    ROOT,
    _Client,
    _server,
)
from tests.test_personal_agent_provision_after_detach_postgres import (
    _fresh_azure_home,
    _row,
    _seed,
)

GCP = "https://one-pod-ha1-example-uc.a.run.app"
AZURE = "https://ca-hussh-one-pod.example.eastus2.azurecontainerapps.io"
DETACHED = {"detachedPlacements": [{"backend_metadata": {"endpoint": {"url": GCP, "version": 1}}}]}


def test_no_detached_home_keeps_the_original_rules():
    assert _detached_endpoint_floor({}) == 0
    first = _next_endpoint({}, url=AZURE, pod_key_id="k1")
    assert first == {"version": 1, "url": AZURE, "podKeyId": "k1"}
    assert _next_endpoint(first, url=AZURE, pod_key_id="k1") == first
    assert _next_endpoint(first, url=AZURE, pod_key_id="k2")["version"] == 2


def test_a_new_home_starts_above_the_detached_one():
    floor = _detached_endpoint_floor(DETACHED)
    assert floor == 1
    assert _next_endpoint({}, url=AZURE, pod_key_id="k1", floor=floor)["version"] == 2


def test_a_home_already_published_at_the_old_version_is_advanced_once():
    floor = _detached_endpoint_floor(DETACHED)
    live = {"version": 1, "url": AZURE, "podKeyId": "k1"}
    advanced = _next_endpoint(live, url=AZURE, pod_key_id="k1", floor=floor)
    assert advanced == {"version": 2, "url": AZURE, "podKeyId": "k1"}
    assert _next_endpoint(advanced, url=AZURE, pod_key_id="k1", floor=floor) == advanced


@pytest.mark.parametrize(
    "metadata",
    [
        {"detachedPlacements": "bad"},
        {"detachedPlacements": [None, {"backend_metadata": None}, {"backend_metadata": {}}]},
        {"detachedPlacements": [{"backend_metadata": {"endpoint": {"version": "9"}}}]},
    ],
)
def test_malformed_detach_records_never_raise_the_floor(metadata):
    assert _detached_endpoint_floor(metadata) == 0


pg_only = pytest.mark.skipif(find_pg_bin() is None, reason="local PostgreSQL unavailable")


@pytest.fixture
def pg(monkeypatch):
    pytest.importorskip("psycopg2")
    server = _server(monkeypatch, last=953)
    try:
        yield server
    finally:
        server.stop()


@pg_only
def test_the_live_state_is_republished_above_the_pinned_version(pg: TempPostgres):
    _fresh_azure_home(pg)
    readiness = {"verified": True, "serviceUid": "svc", "podKeyId": "k1", "url": AZURE}
    metadata = {
        **DETACHED,
        "ingress": "direct",
        "url": AZURE,
        "serviceUid": "svc",
        "directReadiness": readiness,
        "endpoint": {"url": AZURE, "version": 1, "podKeyId": "k1"},
    }
    _seed(
        pg,
        "UPDATE personal_agent_registry SET status='provisioned', pod_key_id='k1',"
        " pod_pubkey='cHVi', backend_metadata=%s::jsonb WHERE user_id=%s",
        (json.dumps(metadata), OWNER),
    )
    db = SimpleNamespace(engine=_Client(pg)._engine)
    published = asyncio.run(
        record_endpoint(
            db, user_id=OWNER, hushh_id=HUSHH_ID, pod_key_id="k1",
            pod_public_key="cHVi", service_uid="svc", url=AZURE,
        )
    )  # fmt: skip
    assert published == {"version": 2, "url": AZURE, "podKeyId": "k1"}
    assert _row(pg)["backend_metadata"]["endpoint"]["version"] == 2


@pg_only
@pytest.mark.asyncio
async def test_leaving_a_replaced_stage_gateway_publishes_a_newer_address(
    pg: TempPostgres, monkeypatch: pytest.MonkeyPatch
):
    """The guarded registry accepts the move, and apps pinned to the old address follow it."""
    from hushh_mcp.services.personal_agent_registry_repo import PersonalAgentRegistryRepo
    from hushh_mcp.services.pooled_sandbox_cutover import ensure_pooled_sandbox_placement
    from tests.test_pooled_sandbox_cutover import (
        _NEW_DARK_EDGE,
        _OLD_DARK_EDGE,
        _enable_cutover,
        _FakeGrants,
        _FakeJobs,
        _RefusingGrants,
    )

    pg.apply_file(ROOT / "db/migrations/462_hosted_ace_deployment_target.sql")
    repo = PersonalAgentRegistryRepo(client=_Client(pg))
    db = SimpleNamespace(engine=_Client(pg)._engine)
    _enable_cutover(monkeypatch)

    async def read_then_publish(edge: str, grants: object) -> dict:
        monkeypatch.setenv("HUSSH_SANDBOX_EDGE_PUBLIC_URL", edge)
        row = await ensure_pooled_sandbox_placement(
            user_id=OWNER, registry=repo, job_repo=_FakeJobs(), grant_service=grants
        )
        assert row is not None
        published = await record_endpoint(
            db,
            user_id=OWNER,
            hushh_id=row["hushh_id"],
            pod_key_id=row["pod_key_id"],
            pod_public_key=row["pod_pubkey"],
            service_uid=row["backend_metadata"]["serviceUid"],
            url=row["a2a_route"],
        )
        assert published is not None
        return published

    first = await read_then_publish(_OLD_DARK_EDGE, _FakeGrants())
    second = await read_then_publish(_NEW_DARK_EDGE, _RefusingGrants())

    assert first["url"].startswith(_OLD_DARK_EDGE) and first["version"] == 1
    assert second["url"].startswith(_NEW_DARK_EDGE) and second["version"] == 2
    assert _row(pg)["a2a_route"] == second["url"]


@pg_only
@pytest.mark.asyncio
@pytest.mark.parametrize("saved_since", ["device", "deletion", "address"])
async def test_a_slow_move_keeps_what_another_request_saved(
    pg: TempPostgres, monkeypatch: pytest.MonkeyPatch, saved_since: str
):
    """Two first opens after a stage deploy overlap: the slower one still holds the old row."""
    from hushh_mcp.services.personal_agent_registry_repo import PersonalAgentRegistryRepo
    from hushh_mcp.services.pooled_sandbox_cutover import ensure_pooled_sandbox_placement
    from tests.test_pooled_sandbox_cutover import (
        _NEW_DARK_EDGE,
        _OLD_DARK_EDGE,
        _enable_cutover,
        _FakeGrants,
        _FakeJobs,
    )

    pg.apply_file(ROOT / "db/migrations/462_hosted_ace_deployment_target.sql")
    repo = PersonalAgentRegistryRepo(client=_Client(pg))
    _enable_cutover(monkeypatch)

    async def open_agent(row: dict | None = None) -> dict:
        opened = await ensure_pooled_sandbox_placement(
            user_id=OWNER,
            existing_row=row,
            registry=repo,
            job_repo=_FakeJobs(),
            grant_service=_FakeGrants(),
        )
        assert opened is not None
        return opened

    monkeypatch.setenv("HUSSH_SANDBOX_EDGE_PUBLIC_URL", _OLD_DARK_EDGE)
    read_early = await open_agent()
    monkeypatch.setenv("HUSSH_SANDBOX_EDGE_PUBLIC_URL", _NEW_DARK_EDGE)
    if saved_since == "address":
        await open_agent()
    else:
        change = {
            "device": """{"puppyAccess": {"mac": {"enabled": true}}}""",
            "deletion": """{"erasure": {"phase": "started"}}""",
        }[saved_since]
        pg.execute(
            "UPDATE personal_agent_registry SET backend_metadata = backend_metadata || "
            f"'{change}'::jsonb WHERE user_id = '{OWNER}'"
        )
    before = _row(pg)

    await open_agent(read_early)

    after = _row(pg)
    if saved_since == "device":
        assert after["a2a_route"].startswith(_NEW_DARK_EDGE)
        assert after["backend_metadata"]["puppyAccess"] == {"mac": {"enabled": True}}
    else:
        assert after == before
