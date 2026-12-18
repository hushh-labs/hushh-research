"""Stopping sharing must end the intended person's access and nobody else's.

Live tokens are one per holder and scope, so two people can hold the same
scope at once. A revoke matched on the scope alone used to take whichever
token came first.
"""

from __future__ import annotations

from typing import Any
from unittest.mock import AsyncMock, MagicMock

import pytest

from hushh_mcp.services.consent_lifecycle_service import (
    ConsentLifecycleError,
    ConsentLifecycleService,
)

SCOPE = "attr.food.preferences"


def _token(agent_id: str, request_id: str, scope: str = SCOPE) -> dict[str, Any]:
    return {"scope": scope, "agent_id": agent_id, "request_id": request_id, "id": request_id}


def _service(tokens: list[dict[str, Any]]) -> tuple[ConsentLifecycleService, AsyncMock]:
    db = MagicMock()
    db.get_active_tokens = AsyncMock(return_value=tokens)
    db.get_active_internal_tokens = AsyncMock(return_value=[])
    service = ConsentLifecycleService(
        consent_db=db, identifiers_resolver=AsyncMock(return_value=["owner"])
    )
    revoke_row = AsyncMock(return_value={"status": "revoked", "message": "ok", "lockVault": False})
    service._revoke_token_row = revoke_row  # type: ignore[method-assign]
    return service, revoke_row


@pytest.mark.asyncio
async def test_two_people_same_scope_stop_one_by_request_leaves_the_other_live():
    service, revoke_row = _service([_token("sam", "req_sam"), _token("riya", "req_riya")])

    await service.revoke_active_grant("owner", scope=SCOPE, request_id="req_riya")

    revoked = revoke_row.await_args.args[1]
    assert revoked["agent_id"] == "riya"
    assert revoke_row.await_count == 1


@pytest.mark.asyncio
async def test_scope_only_with_two_people_is_refused_and_nothing_is_revoked():
    service, revoke_row = _service([_token("sam", "req_sam"), _token("riya", "req_riya")])

    with pytest.raises(ConsentLifecycleError) as raised:
        await service.revoke_active_grant("owner", scope=SCOPE)

    assert raised.value.code == "CONSENT_GRANT_AMBIGUOUS"
    assert raised.value.status_code == 409
    revoke_row.assert_not_awaited()


@pytest.mark.asyncio
async def test_scope_only_with_one_holder_works_as_before():
    service, revoke_row = _service(
        [_token("sam", "req_sam"), _token("riya", "req_r2", scope="attr.other")]
    )

    await service.revoke_active_grant("owner", scope=SCOPE)

    assert revoke_row.await_args.args[1]["agent_id"] == "sam"


@pytest.mark.asyncio
async def test_a_request_id_that_matches_no_live_grant_is_a_coded_not_found():
    service, revoke_row = _service([_token("sam", "req_sam_renewed")])

    with pytest.raises(ConsentLifecycleError) as raised:
        await service.revoke_active_grant("owner", scope=SCOPE, request_id="req_sam_old")

    assert raised.value.code == "CONSENT_GRANT_NOT_FOUND"
    assert raised.value.status_code == 404
    revoke_row.assert_not_awaited()
