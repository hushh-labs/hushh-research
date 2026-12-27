"""Missing receiving-key recovery and queue fairness against isolated PostgreSQL."""

import pytest
from sqlalchemy import text

from hushh_mcp.services.pkm_answer_request_service import (
    AnswerRequestError,
    PkmAnswerRequestService,
)
from tests.services.test_pkm_answer_requests_postgres import (  # noqa: F401
    ENVELOPE,
    OWNER,
    REQUESTER,
    StubResolver,
    _db,
    _deliver_composed,
    _fixture_catalog,
    answer_engine,
    clean,
    connector_postgres_url,
)


async def _approve_for(service, requester):
    request_id = (
        await service.create(
            requester_user_id=requester,
            owner_user_id=OWNER,
            question="What are your travel preferences?",
        )
    )["requestId"]
    await service.resolve_pending(request_id=request_id)
    await service.approve(
        owner_user_id=OWNER,
        request_id=request_id,
        scopes=["attr.travel.trips"],
        amount_cents=1000,
        model_processing_consent=True,
    )
    return request_id


async def test_keyless_requests_are_visible_and_cannot_starve_ready_work(answer_engine):  # noqa: F811
    service = PkmAnswerRequestService(
        _db(answer_engine),
        resolver=StubResolver(["attr.travel.trips"]),
        catalog_reader=_fixture_catalog(answer_engine),
    )

    blocked = [await _approve_for(service, REQUESTER) for _ in range(6)]
    ready_requester = "ready-requester"
    with answer_engine.begin() as connection:
        connection.execute(
            text("UPDATE marketplace_recipient_keys SET status='revoked' WHERE user_id=:u"),
            {"u": REQUESTER},
        )
        connection.execute(
            text("INSERT INTO connections(user_a_id,user_b_id,status) VALUES(:a,:b,'active')"),
            {"a": OWNER, "b": ready_requester},
        )
        connection.execute(
            text("""INSERT INTO marketplace_recipient_keys(user_id,key_id,public_key_jwk,algorithm)
          SELECT :u,'ready-key',public_key_jwk,algorithm FROM marketplace_recipient_keys WHERE user_id=:old"""),
            {"u": ready_requester, "old": REQUESTER},
        )
    ready = await _approve_for(service, ready_requester)
    for participant in (OWNER, REQUESTER):
        state = await service.participant_state(user_id=participant, request_id=blocked[0])
        assert state["requesterKeyReady"] is False
        assert state["deliveryRecipientKeyId"] is None
    with pytest.raises(AnswerRequestError, match="request_unavailable"):
        await service.participant_state(user_id=ready_requester, request_id=blocked[0])
    work = await service.claim_answerable(owner_user_id=OWNER, limit=1)
    assert [row["requestId"] for row in work] == [ready]
    assert work[0]["recipientKey"]["keyId"] == "ready-key"
    with answer_engine.begin() as connection:
        connection.execute(
            text("UPDATE marketplace_recipient_keys SET status='active' WHERE user_id=:u"),
            {"u": REQUESTER},
        )
    assert (await service.participant_state(user_id=REQUESTER, request_id=blocked[0]))[
        "requesterKeyReady"
    ] is True
    assert len(await service.claim_answerable(owner_user_id=OWNER, limit=25)) == 7


async def test_rotated_empty_stages_cannot_starve_later_ready_work(answer_engine):  # noqa: F811
    service = PkmAnswerRequestService(
        _db(answer_engine),
        resolver=StubResolver(["attr.travel.trips"]),
        catalog_reader=_fixture_catalog(answer_engine),
    )
    for _ in range(5):
        request = await _approve_for(service, REQUESTER)
        assert await service.deliver(
            owner_user_id=OWNER,
            request_id=request,
            envelope=ENVELOPE,
            has_content=False,
        ) == {"delivered": True, "hasContent": False}
    with answer_engine.begin() as connection:
        connection.execute(
            text("UPDATE marketplace_recipient_keys SET status='revoked' WHERE user_id=:u"),
            {"u": REQUESTER},
        )
        connection.execute(
            text("""INSERT INTO marketplace_recipient_keys(user_id,key_id,public_key_jwk,algorithm)
                    SELECT user_id,'replacement-key',public_key_jwk,algorithm
                    FROM marketplace_recipient_keys WHERE user_id=:u AND key_id='key-1'"""),
            {"u": REQUESTER},
        )
    ready = await _approve_for(service, REQUESTER)
    for _ in range(2):
        work = await service.claim_answerable(owner_user_id=OWNER)
        assert [row["requestId"] for row in work] == [ready]
        assert work[0]["recipientKey"]["keyId"] == "replacement-key"


FAULTS = {
    "empty": "UPDATE pkm_answer_deliveries SET has_content=false WHERE request_id=:r",
    "revoked": "UPDATE marketplace_recipient_keys SET status='revoked' WHERE user_id=:u",
    "foreign": "UPDATE marketplace_recipient_keys SET user_id='foreign-owner' WHERE user_id=:u",
    "terms": "UPDATE pkm_answer_requests SET terms_digest=repeat('a',64) WHERE request_id=:r",
}
COMPOSED_FAULTS = {
    "consent": (
        "UPDATE pkm_answer_requests SET composer_consent_digest=repeat('a',64) WHERE request_id=:r"
    ),
    "receipt": (
        "UPDATE pkm_answer_deliveries SET source_revisions="
        "source_revisions-'_composition_receipt' WHERE request_id=:r"
    ),
}
SEALED_FAULTS = {
    "blob_missing": "UPDATE pkm_answer_deliveries SET vault_blob_ref=NULL WHERE request_id=:r",
    "blob_changed": (
        "UPDATE pkm_answer_deliveries SET vault_blob_ref="
        "jsonb_set(vault_blob_ref,'{sha256}',to_jsonb(repeat('b',64))) WHERE request_id=:r"
    ),
}
PRIVATE_STAGE_FIELDS = {
    "terms_digest",
    "composer_consent_digest",
    "staged_revisions",
    "staged_vault_blob_ref",
    "staged_has_content",
}


async def _assert_prepared(service, request_id, expected):
    for participant in (OWNER, REQUESTER):
        state = await service.participant_state(user_id=participant, request_id=request_id)
        assert state["answerPrepared"] is expected
        assert not PRIVATE_STAGE_FIELDS & state.keys()
    with pytest.raises(AnswerRequestError, match="request_unavailable"):
        await service.participant_state(user_id="stranger", request_id=request_id)


def _break(engine, statement, request_id):
    values = {"r": request_id} if ":r" in statement else {"u": REQUESTER}
    with engine.begin() as connection:
        assert connection.execute(text(statement), values).rowcount == 1


@pytest.mark.parametrize("fault", [None, *FAULTS, *COMPOSED_FAULTS])
async def test_reopened_memory_answer_is_prepared_only_for_its_current_stage(  # noqa: F811
    answer_engine,  # noqa: F811
    fault,
):
    service = PkmAnswerRequestService(
        _db(answer_engine),
        resolver=StubResolver(["attr.travel.trips"]),
        catalog_reader=_fixture_catalog(answer_engine),
    )
    request = await _approve_for(service, REQUESTER)
    await _assert_prepared(service, request, False)
    await _deliver_composed(
        service,
        answer_engine,
        owner_user_id=OWNER,
        request_id=request,
        envelope=ENVELOPE,
        has_content=True,
    )
    if fault:
        _break(answer_engine, {**FAULTS, **COMPOSED_FAULTS}[fault], request)
    await _assert_prepared(service, request, fault is None)


@pytest.mark.parametrize("source_kind", ["vault_blob", "unified_reply"])
@pytest.mark.parametrize("fault", [None, *FAULTS, *SEALED_FAULTS])
async def test_reopened_sealed_reply_is_prepared_only_for_its_current_stage(  # noqa: F811
    answer_engine,  # noqa: F811
    monkeypatch,
    source_kind,
    fault,
):
    monkeypatch.setenv("PKM_ANSWER_COMPOSER_ENABLED", "false")
    service = PkmAnswerRequestService(
        _db(answer_engine), catalog_reader=_fixture_catalog(answer_engine)
    )
    request = (
        await service.create(
            requester_user_id=REQUESTER,
            owner_user_id=OWNER,
            question="Can you share your Fidelity Q4 statement?",
            engagement_mode="owner_deferred",
            format_preference="pdf",
            offered_amount_cents=1500,
        )
    )["requestId"]
    await _assert_prepared(service, request, False)
    staged = await service.stage_vault_blob_release(
        owner_user_id=OWNER,
        request_id=request,
        vault_blob_ref={
            "fileId": "file-1",
            "fileName": "statement.pdf",
            "bytes": 1024,
            "sha256": "a" * 64,
            "scopeLabel": "Brokerage Statements",
        },
        release_price_cents=2500,
        envelope=ENVELOPE,
        source_kind=source_kind,
    )
    assert staged["status"] == "approved"
    if fault:
        _break(answer_engine, {**FAULTS, **SEALED_FAULTS}[fault], request)
    await _assert_prepared(service, request, fault is None)
