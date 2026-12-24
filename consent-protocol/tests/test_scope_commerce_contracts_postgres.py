"""Consumer consent, human purchase and immutable financial-history contracts."""

from __future__ import annotations

import importlib
import json
from dataclasses import replace
from uuid import uuid4

import pytest

from hushh_mcp.consent import paid_admission
from hushh_mcp.consent.export_envelope import scope_handle_for_machine_scope
from hushh_mcp.services.scope_commerce.provider_sandbox import SandboxPolicy
from tests import scope_commerce_contract_fixtures as fixtures
from tests.scope_commerce_contract_harness import (
    HANDLE,
    SCOPE,
    PaidContract,
    additional_purchase,
    approved_quote,
    encrypted_package,
    existing_free_grant,
    funded_reservation,
    staged_purchase,
)

connector_postgres_url = fixtures.connector_postgres_url
paid_contract_dsn = fixtures.paid_contract_dsn
paid_contract = fixtures.paid_contract


async def test_payout_management_accepts_no_caller_account_override(
    paid_contract: PaidContract, monkeypatch
):
    from api.routes import scope_commerce

    calls = []

    class Provider:
        async def management_link(self, *, user_id):
            calls.append(user_id)
            return {"url": "https://connect.stripe.com/express/synthetic"}

    monkeypatch.setattr(scope_commerce, "_provider", Provider)
    result = await paid_contract.post("/payouts/manage", {}, "owner")
    assert result.status_code == 200
    assert result.headers["cache-control"] == "private, no-store"
    assert result.json() == {"url": "https://connect.stripe.com/express/synthetic"}
    assert (
        await paid_contract.post("/payouts/manage", {"account_id": "acct_other"}, "owner")
    ).status_code == 422
    assert calls == ["owner"]


def test_paid_scope_schema_readiness_projections_match_registered_migration(monkeypatch):
    monkeypatch.syspath_prepend(str(fixtures.MIGRATIONS.parents[1] / "scripts"))
    generator = importlib.import_module("generate_scope_commerce_schema_contracts")
    projections = generator.expected_contracts()
    assert {path.name for path in projections} == {
        "prod_core_schema.json",
        "dev_minimum_schema.json",
        "uat_integrated_schema.json",
    }
    for path, expected in projections.items():
        assert path.read_text() == json.dumps(expected, indent=2) + "\n", path.name
        assert "scope_commerce_purchases" in expected["required_tables"]
        assert "scope_commerce_balanced" in expected["required_functions"]


@pytest.mark.parametrize("requester_kind", ["developer", "person"])
async def test_exact_registry_owner_approval_creates_no_usable_export(
    paid_contract: PaidContract, requester_kind: str
):
    ctx = paid_contract
    if requester_kind == "person":
        await fixtures.bind_person_request(ctx.pool, ctx.request_id)
    assert HANDLE != scope_handle_for_machine_scope("owner", SCOPE)
    tariff = await ctx.tariff()
    assert tariff.status_code == 200, tariff.text
    premature = await ctx.quote(ctx.request_id)
    assert premature.status_code == 409
    assert premature.json()["detail"]["code"] == "owner_approval_required"
    assert (await ctx.approve(ctx.request_id, "stranger")).status_code == 404
    approval = await ctx.approve(ctx.request_id)
    assert approval.status_code == 200, approval.text
    assert approval.json()["status"] == "approved_awaiting_payment"
    assert "consent_token" not in approval.text and "token_id" not in approval.text
    async with ctx.pool.acquire() as conn:
        assert (
            await conn.fetchval(
                "SELECT COUNT(*) FROM consent_exports WHERE grant_id=$1", ctx.request_id
            )
            == 0
        )
        assert (
            await conn.fetchval("SELECT action FROM consent_audit ORDER BY id DESC LIMIT 1")
            == "CONSENT_PAID_APPROVED"
        )
    quote = await ctx.quote(ctx.request_id)
    assert quote.status_code == 200, quote.text
    assert quote.json()["scope_handle"] == HANDLE
    assert quote.json()["machine_scope"] == SCOPE
    assert quote.json()["amount_cents"] == 1


async def test_funded_reservation_requires_human_confirmation_and_bound_payer(
    paid_contract: PaidContract,
):
    ctx = paid_contract
    assert (await ctx.tariff()).status_code == 200
    quote = await approved_quote(ctx)
    body = {"quote_id": quote["id"], "confirmed": True, "idempotency_key": str(uuid4())}
    assert (await ctx.post("/purchases", {**body, "confirmed": False})).status_code == 422
    assert (await ctx.post("/purchases", body, "stranger")).status_code == 404
    assert (await ctx.post("/purchases", body)).status_code == 409
    await ctx.fund()
    reservation = await ctx.post("/purchases", body)
    assert reservation.status_code == 200, reservation.text
    assert reservation.json()["status"] == "reserved"
    assert (await ctx.service.balance(payer_user_id="payer"))["reservedCents"] == 1
    assert (await ctx.service.earnings(owner_user_id="owner"))["pendingCents"] == 0
    from hushh_mcp.services.marketplace_information_service import MarketplaceInformationService

    metadata = MarketplaceInformationService()
    page = await metadata.scope_commerce_activity(user_id="payer", view="purchases", cursor=None)
    assert [item["request_id"] for item in page["items"]] == [ctx.request_id]
    assert "consent_token" not in json.dumps(page) and "ciphertext" not in json.dumps(page)
    assert (
        await metadata.scope_commerce_activity(user_id="stranger", view="purchases", cursor=None)
    )["items"] == []
    summary = await metadata.scope_commerce_summary(user_id="owner")
    assert summary["earnings"]["pendingCents"] == 0
    assert summary["readiness"]["seller"]["status"] == "eligible"


async def test_cancel_before_activation_is_payer_bound_and_releases_once(
    paid_contract: PaidContract, monkeypatch: pytest.MonkeyPatch
):
    ctx = paid_contract
    reservation = await funded_reservation(ctx)
    path = f"/purchases/{reservation.purchase_id}/cancel"
    operation = {"idempotency_key": str(uuid4())}
    assert (await ctx.post(path, operation, "stranger")).status_code == 404
    assert (await ctx.post(path, operation, "owner")).status_code == 404
    assert (await ctx.post(path, {"idempotency_key": "invalid"})).status_code == 422
    assert (await ctx.service.balance(payer_user_id="payer"))["reservedCents"] == 1
    monkeypatch.setenv("SCOPE_COMMERCE_ENABLED", "false")
    cancelled = await ctx.post(path, operation)
    assert cancelled.status_code == 200, cancelled.text
    assert cancelled.json()["status"] == "revoked"
    assert (await ctx.post(path, operation)).status_code == 200
    balance = await ctx.service.balance(payer_user_id="payer")
    assert balance["reservedCents"] == 0 and balance["balanceCents"] == 50


async def test_active_buyer_nonuse_cannot_cancel_and_owner_revocation_is_immediate(
    paid_contract: PaidContract, monkeypatch: pytest.MonkeyPatch
):
    ctx = paid_contract
    paid = await staged_purchase(ctx)
    await ctx.activate(paid, monkeypatch)
    buyer_cancel = await ctx.post(
        f"/purchases/{paid.reservation.purchase_id}/cancel", {"idempotency_key": str(uuid4())}
    )
    assert buyer_cancel.status_code == 409
    assert buyer_cancel.json()["detail"]["code"] == "buyer_cancellation_after_activation_denied"
    path = f"/purchases/{paid.reservation.purchase_id}/revoke"
    operation = {"idempotency_key": str(uuid4())}
    assert (await ctx.post(path, operation, "stranger")).status_code == 404
    assert (await ctx.post(path, operation, "payer")).status_code == 404
    monkeypatch.setenv("SCOPE_COMMERCE_ENABLED", "false")
    revoked = await ctx.post(path, operation, "owner")
    assert revoked.status_code == 200, revoked.text
    assert revoked.json()["status"] == "revoked"
    assert (await ctx.post(path, operation, "owner")).status_code == 200
    assert await paid_admission.paid_grant_is_admitted(paid.grant.token, paid.metadata) is False
    assert await paid.grant.exports() == [None] * 4
    assert (await ctx.service.balance(payer_user_id="payer"))["balanceCents"] == 50

    account = (await ctx.get("/account")).json()
    assert account["balance"]["available_cents"] == 50
    assert len(account["funding_lots"]) == 1
    source = account["funding_lots"][0]
    assert source["refundable_cents"] == 50
    assert (await ctx.get("/account", "stranger")).json()["funding_lots"] == []
    refund_id = str(uuid4())
    await ctx.service.reserve_funding_refund(
        user_id="payer", funding_id=source["id"], refund_id=refund_id, amount_cents=10
    )
    assert (await ctx.get("/account")).json()["funding_lots"][0]["refundable_cents"] == 40
    await ctx.service.settle_funding_refund(
        refund_id=refund_id, provider_refund_id="re_contract", status="failed"
    )
    assert (await ctx.get("/account")).json()["funding_lots"][0]["refundable_cents"] == 50
    await ctx.service.freeze_funding_dispute(
        charge_id="ch_contract", dispute_id="dp_contract", amount_cents=50
    )
    assert (await ctx.get("/account")).json()["funding_lots"][0]["refundable_cents"] == 0


async def _stored_exports(ctx: PaidContract) -> dict[str, str]:
    async with ctx.pool.acquire() as conn:
        rows = await conn.fetch("SELECT grant_id,encrypted_data FROM consent_exports")
    return {row["grant_id"]: row["encrypted_data"] for row in rows}


@pytest.mark.parametrize("activated", [False, True], ids=["cancelled", "revoked"])
async def test_ending_a_purchase_deletes_only_its_own_stored_export(
    paid_contract: PaidContract, monkeypatch: pytest.MonkeyPatch, activated: bool
):
    ctx = paid_contract
    free = await existing_free_grant(ctx)
    ended = await staged_purchase(ctx)
    kept = await additional_purchase(ctx)
    before = await _stored_exports(ctx)
    assert set(before) == {free.request_id, ended.grant.request_id, kept.grant.request_id}
    assert before[ended.grant.request_id] == encrypted_package(ended.context)["ciphertext"]
    suffix, identity = ("cancel", "payer")
    path = f"/purchases/{ended.reservation.purchase_id}"
    operation = {"idempotency_key": str(uuid4())}
    if activated:
        await ctx.activate(ended, monkeypatch)
        # A refused end changes nothing: the buyer cannot cancel active access.
        assert (await ctx.post(f"{path}/cancel", operation, "payer")).status_code == 409
        suffix, identity = ("revoke", "owner")
    assert (await ctx.post(f"{path}/{suffix}", operation, "stranger")).status_code == 404
    assert await _stored_exports(ctx) == before

    response = await ctx.post(f"{path}/{suffix}", operation, identity)
    assert response.status_code == 200, response.text
    remaining = {key: value for key, value in before.items() if key != ended.grant.request_id}
    assert await _stored_exports(ctx) == remaining

    # Already absent, then left behind by an older release: both end the same way.
    for leftover in (False, True):
        if leftover:
            async with ctx.pool.acquire() as conn:
                await conn.execute(
                    "UPDATE consent_exports SET grant_id=$1 WHERE grant_id=$2",
                    ended.grant.request_id,
                    kept.grant.request_id,
                )
            remaining = {free.request_id: before[free.request_id]}
        repeated = await ctx.post(f"{path}/{suffix}", operation, identity)
        assert repeated.status_code == 200, repeated.text
        assert repeated.json()["status"] == "revoked"
        assert await _stored_exports(ctx) == remaining


async def test_a_failed_export_delete_leaves_the_purchase_and_money_unchanged(
    paid_contract: PaidContract, monkeypatch: pytest.MonkeyPatch
):
    ctx = paid_contract
    paid = await staged_purchase(ctx)
    await ctx.activate(paid, monkeypatch)
    before = await _stored_exports(ctx)
    async with ctx.pool.acquire() as conn:
        await conn.execute("""CREATE FUNCTION refuse_delete() RETURNS TRIGGER LANGUAGE plpgsql
            AS $$ BEGIN RAISE EXCEPTION 'synthetic delete failure'; END $$;
            CREATE TRIGGER refuse_delete BEFORE DELETE ON consent_exports
            FOR EACH ROW EXECUTE FUNCTION refuse_delete();""")
    with pytest.raises(Exception, match="synthetic delete failure"):
        await paid_admission.end_paid_purchase(
            "owner", str(paid.reservation.purchase_id), as_owner=True
        )
    # No half-ended purchase: refund, status and copy roll back together, so a retry works.
    purchase = await ctx.service.lookup_by_request(paid.reservation.request_id)
    assert purchase["status"] == "active"
    assert (await ctx.service.balance(payer_user_id="payer"))["balanceCents"] == 49
    assert await _stored_exports(ctx) == before
    async with ctx.pool.acquire() as conn:
        await conn.execute("DROP TRIGGER refuse_delete ON consent_exports")
    await paid_admission.end_paid_purchase(
        "owner", str(paid.reservation.purchase_id), as_owner=True
    )
    assert await _stored_exports(ctx) == {}


@pytest.mark.parametrize("activated", [False, True], ids=["cancelled", "revoked"])
async def test_terminal_history_preserves_accepted_quote_after_tariff_edit(
    paid_contract: PaidContract, monkeypatch: pytest.MonkeyPatch, activated: bool
):
    ctx = paid_contract
    reservation = await funded_reservation(ctx)
    if activated:
        paid = await ctx.stage(reservation, await ctx.prepare(reservation))
        await ctx.activate(paid, monkeypatch)
    changed = await ctx.tariff(99, 7200)
    assert changed.status_code == 200, changed.text
    suffix, identity = ("revoke", "owner") if activated else ("cancel", "payer")
    ended = await ctx.post(
        f"/purchases/{reservation.purchase_id}/{suffix}",
        {"idempotency_key": str(uuid4())},
        identity,
    )
    assert ended.status_code == 200, ended.text
    for identity in ("owner", "payer"):
        history = await ctx.get(f"/requests/{reservation.request_id}", identity)
        assert history.status_code == 200, history.text
        receipt = history.json()
        assert receipt["purchase"]["status"] == "revoked"
        assert receipt["purchase"]["access_allowed"] is False
        assert receipt["purchase"]["quote_id"] == reservation.quote["id"]
        assert receipt["purchase"]["amount_cents"] == 1
        assert receipt["duration_seconds"] == 3600
        assert receipt["tariff"]["price_cents"] == 1
        assert receipt["tariff"]["base_duration_seconds"] == 3600
    for path in (f"/requests/{reservation.request_id}", f"/purchases/{reservation.purchase_id}"):
        assert (await ctx.get(path, "stranger")).status_code == 404


async def _connected_people(ctx):
    owner_ref, payer_ref = uuid4(), uuid4()
    async with ctx.pool.acquire() as c:
        await c.execute("""CREATE TABLE actor_profiles(user_id TEXT PRIMARY KEY,
          public_person_ref UUID NOT NULL, public_profile_status TEXT NOT NULL);
          CREATE TABLE actor_identity_cache(user_id TEXT PRIMARY KEY, display_name TEXT);
          CREATE TABLE connections(user_a_id TEXT,user_b_id TEXT,status TEXT);""")
        await c.executemany(
            "INSERT INTO actor_profiles VALUES($1,$2,'active')",
            [("owner", owner_ref), ("payer", payer_ref)],
        )
        await c.executemany(
            "INSERT INTO actor_identity_cache VALUES($1,$2)",
            [("owner", "Owner Name"), ("payer", "Buyer Name")],
        )
        await c.execute("INSERT INTO connections VALUES('owner','payer','active')")
    return owner_ref, payer_ref


async def test_request_names_and_open_link_follow_connected_owner_and_active_term(
    paid_contract, monkeypatch
):
    from datetime import UTC, datetime, timedelta

    from api.routes import scope_commerce_reads

    ctx = paid_contract
    owner_ref, _ = await _connected_people(ctx)
    monkeypatch.setattr(
        scope_commerce_reads, "active_directory_user_ids", lambda ids, **_: set(ids)
    )
    await ctx.tariff()
    before = (await ctx.get("/requests/" + ctx.request_id)).json()
    assert before["counterpart_label"] == "Owner Name"
    assert before["counterpart_person_ref"] is None
    reservation = await funded_reservation(ctx)
    paid = await ctx.stage(reservation, await ctx.prepare(reservation))
    async with ctx.pool.acquire() as c:
        await c.execute(
            "UPDATE contract_clock SET observed_at=$1",
            datetime.fromtimestamp(paid.context["starts_at_ms"] / 1000, UTC) + timedelta(seconds=1),
        )
    payer = (await ctx.get("/requests/" + ctx.request_id)).json()
    owner = (await ctx.get("/requests/" + ctx.request_id, "owner")).json()
    assert payer["purchase"]["status"] == "active"
    assert payer["counterpart_label"] == "Owner Name"
    assert payer["counterpart_person_ref"] == str(owner_ref)
    assert owner["counterpart_label"] == "Buyer Name" and owner["counterpart_person_ref"] is None
    assert (
        not {"_counterpart_user_id", "owner_user_id", "payer_user_id", "email", "phone"}
        & payer.keys()
    )
    monkeypatch.setattr(scope_commerce_reads, "active_directory_user_ids", lambda ids, **_: set())
    assert (await ctx.get("/requests/" + ctx.request_id)).json()["counterpart_person_ref"] is None


@pytest.mark.parametrize("state", ["pending", "removed", "private", "retired"])
async def test_connected_commerce_metadata_refuses_ineligible_people(
    paid_contract, monkeypatch, state
):
    from api.routes import scope_commerce_reads

    ctx = paid_contract
    await _connected_people(ctx)
    monkeypatch.setattr(
        scope_commerce_reads, "active_directory_user_ids", lambda ids, **_: set(ids)
    )
    async with ctx.pool.acquire() as c:
        if state in {"pending", "removed"}:
            await c.execute("UPDATE connections SET status=$1", state)
        elif state == "private":
            await c.execute(
                "UPDATE actor_profiles SET public_profile_status='private' WHERE user_id='owner'"
            )
        else:
            await c.execute(
                "INSERT INTO account_deletion_tombstones VALUES('sha256:' || encode(sha256(convert_to('owner','UTF8')),'hex'),'complete')"
            )
    assert await scope_commerce_reads._connected_counterpart("payer", "owner", can_open=True) == {}


@pytest.mark.parametrize("retire", [False, True])
async def test_connected_commerce_metadata_rechecks_authority_after_provider_read(
    paid_contract, monkeypatch, retire
):
    import asyncio

    from api.routes import scope_commerce_reads

    ctx = paid_contract
    await _connected_people(ctx)
    loop = asyncio.get_running_loop()

    async def remove():
        async with ctx.pool.acquire() as c:
            if retire:
                await c.execute(
                    "INSERT INTO account_deletion_tombstones VALUES('sha256:' || encode(sha256(convert_to('owner','UTF8')),'hex'),'complete')"
                )
            else:
                await c.execute("UPDATE connections SET status='removed'")

    def observe(ids, **_):
        asyncio.run_coroutine_threadsafe(remove(), loop).result(timeout=5)
        return set(ids)

    monkeypatch.setattr(scope_commerce_reads, "active_directory_user_ids", observe)
    result = await scope_commerce_reads._connected_counterpart("payer", "owner", can_open=True)
    assert result == {"counterpart_person_ref": None}


async def test_activity_is_owner_bound_keyset_and_read_only(paid_contract: PaidContract):
    from tests.scope_commerce_contract_harness import reserve_quote

    ctx = paid_contract
    first = await funded_reservation(ctx)
    second_request = await ctx.additional_request()
    second = await reserve_quote(ctx, await approved_quote(ctx, second_request), second_request)
    page = await ctx.get("/activity?view=purchases&limit=1")
    assert page.status_code == 200, page.text
    assert page.headers["cache-control"] == "private, no-store"
    data = page.json()
    assert len(data["items"]) == 1 and data["next_cursor"]
    from urllib.parse import urlencode

    next_page = await ctx.get(
        "/activity?" + urlencode({"view": "purchases", "limit": 1, "cursor": data["next_cursor"]})
    )
    assert next_page.status_code == 200, next_page.text
    assert next_page.json()["next_cursor"] is None
    assert {data["items"][0]["purchase_id"], next_page.json()["items"][0]["purchase_id"]} == {
        first.purchase_id,
        second.purchase_id,
    }
    sales = await ctx.get("/activity?view=sales", "owner")
    assert len(sales.json()["items"]) == 2
    assert all(item["kind"] == "sale" for item in sales.json()["items"])
    wrong_subject = await ctx.get(
        "/activity?" + urlencode({"view": "purchases", "cursor": data["next_cursor"]}), "stranger"
    )
    wrong_view = await ctx.get(
        "/activity?" + urlencode({"view": "sales", "cursor": data["next_cursor"]})
    )
    assert wrong_subject.status_code == wrong_view.status_code == 422
    async with ctx.pool.acquire() as c:
        before = await c.fetchval("SELECT count(*) FROM scope_commerce_wallets")
    empty = await ctx.get("/activity", "stranger")
    assert empty.json() == {"items": [], "next_cursor": None}
    async with ctx.pool.acquire() as c:
        assert await c.fetchval("SELECT count(*) FROM scope_commerce_wallets") == before
    transactions = await ctx.get("/activity")
    assert {item["kind"] for item in transactions.json()["items"]} == {"purchase", "funding"}
    for forbidden in (
        "consent_token",
        "ciphertext",
        "wrapped_export_key",
        "payment_intent",
        "charge_id",
        "payer_user_id",
        "owner_user_id",
    ):
        assert forbidden not in transactions.text
    assert (await ctx.get("/activity?limit=101")).status_code == 422
    assert (await ctx.get("/requests/" + ctx.request_id, "stranger")).status_code == 404
    paid = await ctx.stage(first, await ctx.prepare(first))
    async with ctx.pool.acquire() as c:
        from datetime import UTC, datetime, timedelta

        await c.execute(
            "UPDATE contract_clock SET observed_at=$1",
            datetime.fromtimestamp(paid.context["starts_at_ms"] / 1000, UTC) + timedelta(seconds=1),
        )
        await c.execute(
            "UPDATE developer_connector_keys SET connector_public_key='cnJycnJycnJycnJycnJycnJycnJycnJycnJycnJycnI='"
        )
    rotated = await ctx.get("/activity?view=purchases")
    assert (
        next(item for item in rotated.json()["items"] if item["purchase_id"] == first.purchase_id)[
            "status"
        ]
        == "access_blocked"
    )


async def test_negative_net_requires_exact_owner_review_at_prepare_and_stage(
    paid_contract: PaidContract,
):
    from tests.scope_commerce_contract_harness import reserve_quote
    from tests.services.test_scope_commerce_core_support import fund

    ctx = paid_contract
    assert (await ctx.tariff()).status_code == 200
    quote = await approved_quote(ctx)
    await fund(ctx.service, 50, 1_000_000)
    reservation = await reserve_quote(ctx, quote, ctx.request_id)
    request = await ctx.get("/requests/" + ctx.request_id, "owner")
    assert request.status_code == 200, request.text
    review = request.json()["negative_net_acknowledgement"]
    assert review["gross_cents"] == 1 and review["net_earnings_micro_usd"] == -10_000
    assert request.json()["purchase"]["net_earnings_micro_usd"] == review["net_earnings_micro_usd"]
    assert (await ctx.get("/requests/" + ctx.request_id)).json()[
        "negative_net_acknowledgement"
    ] is None
    path = "/purchases/" + reservation.purchase_id
    body = {"source_revisions": {"content_revision": 1, "manifest_revision": 1}}
    assert (await ctx.post(path + "/prepare", body, "payer")).status_code == 404
    assert (await ctx.post(path + "/prepare", body, "owner")).status_code == 409
    ack = {"version": 1, "binding": review["binding"], "acknowledged": True}
    for invalid in ({**ack, "binding": "0" * 64}, {**ack, "acknowledged": False}):
        assert (
            await ctx.post(
                path + "/prepare", {**body, "negative_net_acknowledgement": invalid}, "owner"
            )
        ).status_code == 409
    async with ctx.pool.acquire() as c:
        assert (
            await c.fetchval(
                "SELECT status FROM scope_commerce_purchases WHERE request_id=$1", ctx.request_id
            )
            == "reserved"
        )
        assert await c.fetchval("SELECT count(*) FROM consent_exports") == 0
    prepared = await ctx.post(
        path + "/prepare", {**body, "negative_net_acknowledgement": ack}, "owner"
    )
    assert prepared.status_code == 200, prepared.text
    stage = {
        "preparation_id": prepared.json()["preparation_id"],
        "envelope": encrypted_package(prepared.json()),
    }
    assert (await ctx.post(path + "/stage", stage, "owner")).status_code == 409
    completed = await ctx.post(
        path + "/stage", {**stage, "negative_net_acknowledgement": ack}, "owner"
    )
    assert completed.status_code == 200, completed.text
    replay = await ctx.post(
        path + "/stage", {**stage, "negative_net_acknowledgement": ack}, "owner"
    )
    assert replay.status_code == 200, replay.text
    async with ctx.pool.acquire() as c:
        rows = await c.fetch(
            "SELECT action,metadata FROM consent_audit WHERE request_id=$1 AND action='CONSENT_PAID_COST_ACKNOWLEDGED'",
            ctx.request_id,
        )
        assert len(rows) == 2
        assert {json.loads(row["metadata"])["phase"] for row in rows} == {"prepare", "stage"}
        assert all(json.loads(row["metadata"])["binding"] == review["binding"] for row in rows)
        assert (
            await c.fetchval(
                "SELECT action FROM consent_audit WHERE request_id=$1 ORDER BY issued_at DESC,id DESC LIMIT 1",
                ctx.request_id,
            )
            == "CONSENT_GRANTED"
        )
    ended = await ctx.post(path + "/revoke", {"idempotency_key": str(uuid4())}, "owner")
    assert ended.status_code == 200, ended.text
    terminal = await ctx.get("/requests/" + ctx.request_id, "owner")
    assert terminal.status_code == 200, terminal.text
    assert terminal.json()["negative_net_acknowledgement"] is None
    assert terminal.json()["purchase"]["net_earnings_micro_usd"] == 0


async def test_commerce_readiness_account_are_read_only_and_free_survives_setup_loss(
    paid_contract: PaidContract, monkeypatch: pytest.MonkeyPatch
):
    ctx = paid_contract
    ctx.service.provider_config = replace(
        ctx.service.provider_config,
        sandbox_policy=SandboxPolicy(
            ctx.service.provider_config.platform_account_id, ("owner", "payer")
        ),
    )
    response = await ctx.get("/readiness", "owner")
    assert response.status_code == 200 and response.headers["cache-control"] == "private, no-store"
    assert response.json()["platform"]["status"] == "ready"
    assert response.json()["seller"]["status"] == "eligible"
    unknown = (await ctx.get("/readiness", "stranger")).json()
    assert unknown["seller"]["status"] == "not_onboarded"
    assert unknown["platform"]["status"] == "ready"
    assert unknown["capabilities"] == {
        "set_free_tariff": True,
        "set_paid_tariff": False,
        "approve_paid_request": False,
        "reserve_paid_purchase": False,
        "start_funding": False,
        "start_onboarding": False,
    }
    account = await ctx.get("/account", "stranger")
    assert account.json()["readiness"] == unknown
    assert account.json()["balance"]["available_cents"] == 0
    assert "acct_" not in response.text
    async with ctx.pool.acquire() as c:
        assert await c.fetchval("SELECT count(*) FROM scope_commerce_wallets") == 0
        assert await c.fetchval("SELECT count(*) FROM scope_commerce_sellers") == 0
    assert (await ctx.tariff()).status_code == 200
    ctx.service.provider_config = None
    monkeypatch.delenv("SCOPE_COMMERCE_STRIPE_SECRET_KEY", raising=False)
    missing = (await ctx.get("/readiness", "owner")).json()
    assert missing["platform"]["reason_code"] == "provider_credentials_required"
    assert missing["capabilities"]["set_free_tariff"]
    assert not missing["capabilities"]["approve_paid_request"]
    assert (await ctx.approve(ctx.request_id)).json()["detail"][
        "code"
    ] == "provider_credentials_required"
    lookup = await ctx.get(f"/tariffs?scope_handle={HANDLE}&machine_scope={SCOPE}", "owner")
    assert lookup.json()["tariff"]["price_cents"] == 1
    monkeypatch.setenv("SCOPE_COMMERCE_ENABLED", "false")
    monkeypatch.setenv("SCOPE_COMMERCE_COUNTRY_POLICIES_JSON", "invalid-configuration")
    assert (await ctx.tariff(0)).status_code == 200
    paused = (await ctx.get("/readiness", "owner")).json()
    assert paused["platform"]["reason_code"] == "commerce_disabled"
    assert paused["free"] == {
        "requires_payment_provider": False,
        "requires_owner_approval": True,
        "tariff_controls_available": True,
    }
    # The original commercial request cannot become free when pricing is cleared.
    assert (await ctx.approve(ctx.request_id)).status_code == 503


async def test_readiness_reports_unverified_pin_and_ineligible_seller(paid_contract: PaidContract):
    ctx = paid_contract
    async with ctx.pool.acquire() as c:
        await c.execute(
            "UPDATE scope_commerce_seller_accounts SET eligible=false WHERE user_id='owner'"
        )
    data = (await ctx.get("/readiness", "owner")).json()
    assert data["seller"]["reason_code"] == "seller_not_eligible"
    assert not data["capabilities"]["set_paid_tariff"]
    async with ctx.pool.acquire() as c:
        await c.execute("TRUNCATE scope_commerce_environment")
    data = (await ctx.get("/readiness", "owner")).json()
    assert data["platform"]["status"] == "unverified"
    assert data["platform"]["reason_code"] == "platform_account_unverified"
    assert not data["capabilities"]["start_funding"]


async def test_legacy_free_request_read_requires_binding_and_never_downgrades_paid(
    paid_contract: PaidContract,
):
    ctx = paid_contract
    async with ctx.pool.acquire() as c:
        await c.execute("DROP TABLE scope_commerce_purchases CASCADE")
    assert (await ctx.get("/requests/" + ctx.request_id, "owner")).status_code == 503
    async with ctx.pool.acquire() as c:
        await c.execute("UPDATE consent_audit SET metadata=metadata-'commercial_required'")
        await c.execute(
            'UPDATE consent_audit SET metadata=metadata || \'{"commerce_quote_id":"known-paid"}\'::jsonb'
        )
    assert (await ctx.get("/requests/" + ctx.request_id, "owner")).status_code == 503
    async with ctx.pool.acquire() as c:
        await c.execute("UPDATE consent_audit SET metadata=metadata-'commerce_quote_id'")
    free = await ctx.get("/requests/" + ctx.request_id, "owner")
    assert free.status_code == 200, free.text
    assert free.json()["tariff"] is None and free.json()["purchase"] is None
    assert free.json()["machine_scope"] == SCOPE
    assert "available_balance_cents" not in free.json()
    assert (await ctx.get("/requests/" + ctx.request_id, "stranger")).status_code == 404
    assert (await ctx.tariff()).status_code == 200
    assert (await ctx.get("/requests/" + ctx.request_id, "owner")).status_code == 503


async def _upfront_person(ctx, monkeypatch):
    """Existing authority fixture plus the actual person request correlations."""
    from unittest.mock import AsyncMock

    from hushh_mcp.services.information_request_service import InformationRequestService
    from tests.scope_commerce_contract_harness import FINGERPRINT

    await fixtures.bind_person_request(ctx.pool, ctx.request_id)
    person_ref = str(uuid4())
    async with ctx.pool.acquire() as conn, conn.transaction():
        await conn.execute(
            (fixtures.MIGRATIONS / "460_information_request_upfront_reservation.sql").read_text()
        )
        await conn.execute("""
            ALTER TABLE one_information_request_bundles
              ADD COLUMN idempotency_hash TEXT, ADD COLUMN request_fingerprint TEXT,
              ADD COLUMN cancelled_at TIMESTAMPTZ, ADD COLUMN created_at TIMESTAMPTZ DEFAULT now(),
              ADD UNIQUE(requester_user_id,idempotency_hash);
            ALTER TABLE one_information_request_items ADD UNIQUE(request_id),
              ADD COLUMN scope_ref TEXT, ADD COLUMN scope TEXT, ADD COLUMN label TEXT,
              ADD COLUMN sensitivity TEXT, ADD COLUMN created_at TIMESTAMPTZ DEFAULT now();
            ALTER TABLE one_kyc_client_connectors ADD COLUMN public_key_fingerprint TEXT;
            CREATE TABLE actor_profiles(user_id TEXT PRIMARY KEY, public_person_ref UUID);
            CREATE TABLE actor_identity_cache(user_id TEXT PRIMARY KEY, display_name TEXT,
              custom_photo_url TEXT, photo_url TEXT);
        """)
        await conn.execute(
            "INSERT INTO actor_profiles VALUES('owner',$1),('payer',$2)",
            __import__("uuid").UUID(person_ref),
            uuid4(),
        )
        await conn.execute(
            "UPDATE one_kyc_client_connectors SET public_key_fingerprint=$1", FINGERPRINT
        )

    class Profiles:
        def resolve_scope_refs(self, **kwargs):
            return {"user_id": "owner"}, [
                dict(
                    scopeRef=ref,
                    scope=SCOPE,
                    registry_handle=HANDLE,
                    label="Travel preferences",
                    sensitivity="standard",
                )
                for ref in kwargs["scope_refs"]
            ]

    service = InformationRequestService(profiles=Profiles())
    monkeypatch.setattr(
        "hushh_mcp.services.information_request_service.get_db", service._consent._get_db
    )
    monkeypatch.setattr(
        service._consent, "list_internal_request_events", AsyncMock(return_value=[])
    )
    # Scoped instances use the real ledger; this notification-only courtesy read
    # has no authority bearing and isn't represented in the small schema fixture.
    monkeypatch.setattr(
        type(service._consent), "list_internal_request_events", AsyncMock(return_value=[])
    )
    await ctx.tariff(1)
    return service, dict(
        requester_user_id="payer",
        person_ref=person_ref,
        scope_refs=["scope-one"],
        purpose="Synthetic upfront information request",
        duration_seconds=3600,
        connector_key_id="key",
        idempotency_key=str(uuid4()),
    )


@pytest.mark.parametrize("reviewed_price", [True, False])
async def test_distinct_information_operations_do_not_duplicate_requests_or_coin_holds(
    paid_contract, monkeypatch, reviewed_price
):
    import asyncio
    from uuid import uuid4

    from hushh_mcp.services.information_request_service import InformationRequestError

    ctx = paid_contract
    service, selection = await _upfront_person(ctx, monkeypatch)
    selection = {**selection, "prevent_pending_duplicate": True}
    if not reviewed_price:
        await ctx.tariff(0)
    if reviewed_price:
        await ctx.fund()
    preview = await service.price_preview(
        **{
            key: selection[key]
            for key in ("requester_user_id", "person_ref", "scope_refs", "duration_seconds")
        }
    )
    price = {"price_binding": preview["binding"]} if reviewed_price else {}
    operations = [selection, {**selection, "idempotency_key": str(uuid4())}]
    results = await asyncio.gather(
        *(service.create(**operation, **price) for operation in operations),
        return_exceptions=True,
    )
    accepted = [result for result in results if isinstance(result, dict)]
    refused = [result for result in results if isinstance(result, InformationRequestError)]
    assert len(accepted) == len(refused) == 1
    assert refused[0].status_code == 409
    assert refused[0].code == "INFORMATION_REQUEST_ALREADY_PENDING"
    accepted_operation = operations[
        next(i for i, result in enumerate(results) if isinstance(result, dict))
    ]
    balance = await ctx.service.balance(payer_user_id="payer")
    assert balance["reservedCents"] == (1 if reviewed_price else 0)
    async with ctx.pool.acquire() as connection:
        assert (
            await connection.fetchval(
                "SELECT count(*) FROM one_information_request_bundles WHERE idempotency_hash IS NOT NULL"
            )
            == 1
        )
    async with ctx.pool.acquire() as connection:
        assert await connection.fetchval("SELECT count(*) FROM scope_commerce_reservations") == (
            1 if reviewed_price else 0
        )
        assert (
            await connection.fetchval(
                "SELECT count(*) FROM one_information_request_items i JOIN one_information_request_bundles b USING(bundle_id) WHERE b.idempotency_hash IS NOT NULL"
            )
            == 1
        )
        assert (
            await connection.fetchval(
                "SELECT count(*) FROM consent_audit a JOIN one_information_request_items i ON i.request_id=a.request_id JOIN one_information_request_bundles b USING(bundle_id) WHERE b.idempotency_hash IS NOT NULL AND a.action='REQUESTED'"
            )
            == 1
        )
    await ctx.tariff(2)
    replay = await service.create(**accepted_operation, **price)
    assert replay["bundleId"] == accepted[0]["bundleId"]
    await service.cancel(requester_user_id="payer", bundle_id=replay["bundleId"])
    replay = await service.create(**accepted_operation, **price)
    assert replay["bundleId"] == accepted[0]["bundleId"]
    assert all(item["status"] == "cancelled" for item in replay["items"])
    assert (await ctx.service.balance(payer_user_id="payer"))["reservedCents"] == 0
    await ctx.tariff(1 if reviewed_price else 0)
    fresh_preview = await service.price_preview(
        **{
            key: selection[key]
            for key in ("requester_user_id", "person_ref", "scope_refs", "duration_seconds")
        }
    )
    fresh = await service.create(
        **{**selection, "idempotency_key": str(uuid4())},
        **({"price_binding": fresh_preview["binding"]} if reviewed_price else {}),
    )
    assert fresh["bundleId"] != replay["bundleId"]


@pytest.mark.parametrize("reviewed_price", [True, False])
async def test_omitted_messages_duplicate_option_preserves_legacy_creation(
    paid_contract, monkeypatch, reviewed_price
):
    ctx = paid_contract
    service, selection = await _upfront_person(ctx, monkeypatch)
    if reviewed_price:
        await ctx.fund()
    else:
        assert (await ctx.tariff(0)).status_code == 200
    preview = await service.price_preview(
        **{
            k: selection[k]
            for k in ("requester_user_id", "person_ref", "scope_refs", "duration_seconds")
        }
    )
    price = {"price_binding": preview["binding"]} if reviewed_price else {}
    first = await service.create(**selection, **price)
    second = await service.create(**{**selection, "idempotency_key": str(uuid4())}, **price)
    assert first["bundleId"] != second["bundleId"]
    async with ctx.pool.acquire() as connection:
        assert (
            await connection.fetchval(
                "SELECT count(*) FROM one_information_request_bundles WHERE idempotency_hash IS NOT NULL"
            )
            == 2
        )
        assert await connection.fetchval("SELECT count(*) FROM scope_commerce_reservations") == (
            2 if reviewed_price else 0
        )


async def test_upfront_send_is_atomic_idempotent_and_requires_owner_consent(
    paid_contract, monkeypatch
):
    import asyncio

    from hushh_mcp.services.information_request_service import InformationRequestError

    ctx = paid_contract
    service, selection = await _upfront_person(ctx, monkeypatch)
    preview = await service.price_preview(
        **{
            k: selection[k]
            for k in ("requester_user_id", "person_ref", "scope_refs", "duration_seconds")
        }
    )
    assert preview["totalCoins"] == 1 and preview["shortfallCoins"] == 1
    with pytest.raises(InformationRequestError, match="Add coins"):
        await service.create(**selection, price_binding=preview["binding"])
    async with ctx.pool.acquire() as c:
        assert (
            await c.fetchval(
                "SELECT count(*) FROM one_information_request_bundles WHERE idempotency_hash IS NOT NULL"
            )
            == 0
        )
    await ctx.fund()
    one, two = await asyncio.gather(
        *(service.create(**selection, price_binding=preview["binding"]) for _ in range(2))
    )
    assert one["bundleId"] == two["bundleId"]
    request_id = one["items"][0]["requestId"]
    p = await ctx.service.lookup_by_request(request_id)
    assert p["status"] == "awaiting_owner"
    assert (await ctx.service.balance(payer_user_id="payer"))["reservedCents"] == 1
    assert (await ctx.service.earnings(owner_user_id="owner"))["pendingCents"] == 0
    from hushh_mcp.services.scope_commerce.domain import CommerceError

    with pytest.raises(CommerceError, match="reserved_purchase_required"):
        await ctx.service.preparation_context(
            owner_user_id="owner",
            purchase_id=p["purchaseId"],
            source_revisions={"content_revision": 1, "manifest_revision": 1},
        )
    await ctx.tariff(2)
    replay = await service.create(**selection, price_binding=preview["binding"])
    assert replay["bundleId"] == one["bundleId"]
    with pytest.raises(InformationRequestError, match="different choices"):
        await service.create(
            **{**selection, "purpose": "Different purpose"}, price_binding=preview["binding"]
        )
    from hushh_mcp.services.scope_commerce.provider_config import ScopeCommerceProviderConfig
    from hushh_mcp.services.scope_commerce.stripe_adapter import CommerceProviderError

    def refuse_new_liability(_config):
        raise CommerceProviderError("provider_residual_resolution_unqualified")

    monkeypatch.setattr(
        ScopeCommerceProviderConfig, "require_new_liability_resolution", refuse_new_liability
    )
    # An already funded request still replays and can be approved. New funds refuse.
    assert (await service.create(**selection, price_binding=preview["binding"]))["bundleId"] == one[
        "bundleId"
    ]
    with pytest.raises(CommerceProviderError, match="provider_residual_resolution_unqualified"):
        await ctx.service.reserve_funding(
            payer_user_id="payer", funding_id=str(uuid4()), amount_cents=50
        )
    from api.routes.one import information_requests

    ctx.client._transport.app.include_router(information_requests.router)
    monkeypatch.setattr(information_requests, "_service", lambda: service)
    current_preview = await service.price_preview(
        **{
            k: selection[k]
            for k in ("requester_user_id", "person_ref", "scope_refs", "duration_seconds")
        }
    )
    payload = {k: v for k, v in selection.items() if k != "requester_user_id"}
    payload.update(idempotency_key=str(uuid4()), price_binding=current_preview["binding"])
    refused = await ctx.client.post(
        "/api/one/information-requests", json=payload, headers={"X-Contract-Identity": "payer"}
    )
    assert refused.status_code == 503, refused.text
    assert (
        refused.json()["detail"]
        == "New paid requests are paused. Existing requests remain available."
    )
    async with ctx.pool.acquire() as c:
        assert (
            await c.fetchval(
                "SELECT count(*) FROM one_information_request_bundles WHERE idempotency_hash IS NOT NULL"
            )
            == 1
        )
        assert await c.fetchval("SELECT count(*) FROM scope_commerce_reservations") == 1
    approval = await ctx.approve(request_id)
    assert approval.status_code == 200, approval.text
    assert approval.json()["status"] == "approved_funded"
    again = await ctx.approve(request_id)
    assert again.status_code == 200
    async with ctx.pool.acquire() as c:
        assert (
            await c.fetchval(
                "SELECT count(*) FROM consent_audit WHERE request_id=$1 AND action='CONSENT_PAID_FUNDED'",
                request_id,
            )
            == 1
        )
        assert (
            await c.fetchval("SELECT count(*) FROM consent_exports WHERE grant_id=$1", request_id)
            == 0
        )
        assert (
            await c.fetchval(
                "SELECT status FROM scope_commerce_purchases WHERE request_id=$1", request_id
            )
            == "reserved"
        )


@pytest.mark.parametrize("terminal", ["cancel", "purchase_cancel", "deny", "timeout"])
async def test_upfront_terminal_paths_release_original_funding_once(
    paid_contract, monkeypatch, terminal
):
    from hushh_mcp.services.consent_db import ConsentDBService

    ctx = paid_contract
    service, selection = await _upfront_person(ctx, monkeypatch)
    await ctx.fund()
    preview = await service.price_preview(
        **{
            k: selection[k]
            for k in ("requester_user_id", "person_ref", "scope_refs", "duration_seconds")
        }
    )
    bundle = await service.create(**selection, price_binding=preview["binding"])
    rid = bundle["items"][0]["requestId"]
    if terminal == "cancel":
        await service.cancel(requester_user_id="payer", bundle_id=bundle["bundleId"])
        await service.cancel(requester_user_id="payer", bundle_id=bundle["bundleId"])
    elif terminal == "purchase_cancel":
        async with ctx.pool.acquire() as c:
            purchase_id = await c.fetchval(
                "SELECT purchase_id FROM scope_commerce_purchases WHERE request_id=$1", rid
            )
        operation = {"idempotency_key": str(uuid4())}
        for _ in range(2):
            response = await ctx.post(f"/purchases/{purchase_id}/cancel", operation, "payer")
            assert response.status_code == 200, response.text
            assert response.json()["status"] == "revoked"
    elif terminal == "deny":
        await ConsentDBService().insert_event(
            user_id="owner",
            agent_id="one_person:contract",
            scope=SCOPE,
            action="CONSENT_DENIED",
            request_id=rid,
            metadata={"upfront_price_reviewed": True},
        )
        await ConsentDBService().insert_event(
            user_id="owner",
            agent_id="one_person:contract",
            scope=SCOPE,
            action="CONSENT_DENIED",
            request_id=rid,
            metadata={"upfront_price_reviewed": True},
        )
    else:
        async with ctx.pool.acquire() as c:
            await c.execute("UPDATE contract_clock SET observed_at=observed_at+interval '25 hours'")
        await ctx.service.settle_expired_earnings()
        await ctx.service.settle_expired_earnings()
    balance = await ctx.service.balance(payer_user_id="payer")
    assert balance["balanceCents"] == 50 and balance["reservedCents"] == 0
    async with ctx.pool.acquire() as c:
        assert (
            await c.fetchval(
                "SELECT count(*) FROM scope_commerce_journal WHERE kind='reservation_release'"
            )
            == 1
        )
        if terminal == "purchase_cancel":
            assert (
                await c.fetchval(
                    "SELECT count(*) FROM consent_audit WHERE request_id=$1 AND action='CANCELLED'",
                    rid,
                )
                == 1
            )
            assert (
                await c.fetchval(
                    "SELECT count(*) FROM consent_audit WHERE request_id=$1 AND action='CONSENT_GRANTED'",
                    rid,
                )
                == 0
            )
            assert (
                await c.fetchval("SELECT count(*) FROM consent_exports WHERE grant_id=$1", rid) == 0
            )


async def test_upfront_migration_replay_and_rollback_are_guarded(paid_contract, monkeypatch):
    import asyncpg

    ctx = paid_contract
    service, selection = await _upfront_person(ctx, monkeypatch)
    await ctx.fund()
    preview = await service.price_preview(
        **{
            k: selection[k]
            for k in ("requester_user_id", "person_ref", "scope_refs", "duration_seconds")
        }
    )
    await service.create(**selection, price_binding=preview["binding"])
    async with ctx.pool.acquire() as c:
        async with c.transaction():
            await c.execute(
                (
                    fixtures.MIGRATIONS / "460_information_request_upfront_reservation.sql"
                ).read_text()
            )
        with pytest.raises(asyncpg.RaiseError, match="forward recovery"):
            await c.execute(
                (
                    fixtures.MIGRATIONS
                    / "rollback/460_information_request_upfront_reservation.rollback.sql"
                ).read_text()
            )
        await c.execute("ROLLBACK")


async def test_upfront_price_change_and_second_hold_failure_leave_no_partial_request(
    paid_contract, monkeypatch
):
    from hushh_mcp.services.information_request_service import InformationRequestError
    from hushh_mcp.services.scope_commerce.domain import CommerceError

    ctx = paid_contract
    service, selection = await _upfront_person(ctx, monkeypatch)
    await ctx.fund()
    preview = await service.price_preview(
        **{
            k: selection[k]
            for k in ("requester_user_id", "person_ref", "scope_refs", "duration_seconds")
        }
    )
    await ctx.tariff(2)
    with pytest.raises(InformationRequestError, match="price changed"):
        await service.create(**selection, price_binding=preview["binding"])
    selection["scope_refs"] = ["scope-one", "scope-two"]
    preview = await service.price_preview(
        **{
            k: selection[k]
            for k in ("requester_user_id", "person_ref", "scope_refs", "duration_seconds")
        }
    )
    original = type(ctx.service).reserve_information_request
    calls = 0

    async def fail_second(self, **kwargs):
        nonlocal calls
        calls += 1
        if calls == 2:
            raise CommerceError("synthetic_second_hold_refused")
        return await original(self, **kwargs)

    monkeypatch.setattr(type(ctx.service), "reserve_information_request", fail_second)
    with pytest.raises(CommerceError, match="second_hold"):
        await service.create(**selection, price_binding=preview["binding"])
    assert calls == 2
    async with ctx.pool.acquire() as c:
        assert (
            await c.fetchval(
                "SELECT count(*) FROM one_information_request_bundles WHERE idempotency_hash IS NOT NULL"
            )
            == 0
        )
        assert (
            await c.fetchval(
                "SELECT count(*) FROM one_information_request_items WHERE scope_ref IS NOT NULL"
            )
            == 0
        )
        assert (
            await c.fetchval(
                "SELECT count(*) FROM consent_audit WHERE metadata->>'upfront_price_reviewed'='true'"
            )
            == 0
        )
        assert await c.fetchval("SELECT count(*) FROM scope_commerce_quotes") == 0
        assert await c.fetchval("SELECT count(*) FROM scope_commerce_purchases") == 0
        assert await c.fetchval("SELECT count(*) FROM scope_commerce_reservations") == 0
        assert (
            await c.fetchval(
                "SELECT count(*) FROM scope_commerce_journal WHERE kind='purchase_reserve'"
            )
            == 0
        )
    assert (await ctx.service.balance(payer_user_id="payer"))["balanceCents"] == 50


async def test_reviewed_free_request_cannot_acquire_a_later_payment_step(
    paid_contract, monkeypatch
):
    ctx = paid_contract
    service, selection = await _upfront_person(ctx, monkeypatch)
    assert (await ctx.tariff(0)).status_code == 200
    preview = await service.price_preview(
        **{
            k: selection[k]
            for k in ("requester_user_id", "person_ref", "scope_refs", "duration_seconds")
        }
    )
    assert preview["totalCoins"] == 0
    bundle = await service.create(**selection, price_binding=preview["binding"])
    request_id = bundle["items"][0]["requestId"]
    assert await ctx.service.lookup_by_request(request_id) is None
    assert (await ctx.tariff(2)).status_code == 200
    refused = await ctx.approve(request_id)
    assert refused.status_code == 409, refused.text
    assert await ctx.service.lookup_by_request(request_id) is None
    async with ctx.pool.acquire() as conn:
        assert (
            await conn.fetchval(
                "SELECT count(*) FROM consent_audit WHERE request_id=$1 AND action='CONSENT_PAID_APPROVED'",
                request_id,
            )
            == 0
        )


async def test_live_readiness_stops_new_liability_without_stranding_held_approvals(paid_contract):
    from dataclasses import replace

    from hushh_mcp.services.scope_commerce.provider_config import CountryPayoutPolicy

    ctx = paid_contract
    config = ctx.service._config()
    ctx.service.provider_config = replace(
        config,
        livemode=True,
        approval_refs=("reviewed",) * 5,
        fee_configuration_ref="reviewed-fees",
        countries={"US": CountryPayoutPolicy(50, 30, 0, 0, "reviewed-residual-reference")},
    )
    # This schema is disposable test authority, not a provider account conversion.
    async with ctx.pool.acquire() as c:
        await c.execute("TRUNCATE scope_commerce_environment")
        await c.execute(
            "INSERT INTO scope_commerce_environment(singleton,platform_account_id,livemode) VALUES(true,$1,true)",
            config.platform_account_id,
        )
        await c.execute(
            "UPDATE scope_commerce_seller_accounts SET livemode=true WHERE user_id='owner'"
        )
    state = await ctx.service.readiness(viewer_user_id="owner")
    assert state["platform"]["status"] == "ready"
    assert state["platform"]["reason_code"] == "provider_residual_resolution_unqualified"
    assert state["capabilities"] == dict(
        set_free_tariff=True,
        set_paid_tariff=False,
        approve_paid_request=True,
        reserve_paid_purchase=False,
        start_funding=False,
        start_onboarding=True,
    )
    async with ctx.pool.acquire() as c:
        await c.execute("TRUNCATE scope_commerce_environment")
    assert (await ctx.service.readiness(viewer_user_id="owner"))["platform"][
        "reason_code"
    ] == "platform_account_unverified"
