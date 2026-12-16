"""Owner-only Google connector account inventory and individual disconnect, over sealed custody."""

from __future__ import annotations

from typing import Optional

from fastapi import APIRouter, Header, HTTPException, Query

from api.routes.one.pod_owner_door import admit_owner_local, owner_local_door
from hushh_mcp.services import pod_connector_credentials as store
from hushh_mcp.services.pod_mail_accounts import (
    ACCOUNT_ID,
    MULTI_ACCOUNT_CONNECTORS,
    public_account_id,
)
from hushh_mcp.services.pod_self_registration import pod_key_is_durable
from hushh_mcp.services.pod_session_authority import SCOPE_POD_CONFIG, SCOPE_POD_STATUS

router = APIRouter(prefix="/connectors", tags=["personal-agent"])


def _checked_multi_connector(connector_id: str) -> str:
    if connector_id not in MULTI_ACCOUNT_CONNECTORS:
        raise HTTPException(404, detail="not found")
    return connector_id


async def account_inventory(
    *,
    consent_token: str,
    connector_id: str = "gmail",
    verifier=None,
    session=None,
    log=None,
) -> dict:
    checked = _checked_multi_connector(connector_id)
    await admit_owner_local(
        consent_token, verifier=verifier, session=session, scope=SCOPE_POD_STATUS
    )
    try:
        accounts = store.connector_account_credentials(checked, include_hub_bridge=True)
    except store.ConnectorCredentialsUnavailable:
        await store.ensure_loaded(log, force=True)
        try:
            accounts = store.connector_account_credentials(checked, include_hub_bridge=True)
        except store.ConnectorCredentialsUnavailable:
            raise HTTPException(503, detail={"code": "CONNECTOR_CREDENTIALS_UNAVAILABLE"}) from None
    durable_sources = pod_key_is_durable() if (checked == "gmail" and accounts) else False
    rows = []
    for item in accounts:
        bridged = item.client_profile == store.HUB_BRIDGED_PROFILE
        effective_status = store.effective_credential_status(item)
        permissions = store.connector_permissions(item, connector_id=checked)
        row = {
            "accountId": public_account_id(item),
            "credentialId": None if bridged else item.credential_id,
            "email": item.account_email or None,
            "provider": "google",
            "status": effective_status,
            "isDefault": not bool(item.account_id),
            **permissions,
        }
        if bridged:
            # A broker grant is not a local disconnect or receipt-sync handle.
            row["custody"] = "hub"
        if checked == "gmail":
            row["receiptSyncAvailable"] = (
                not bridged and durable_sources and permissions["capabilities"]["read"]
            )
        rows.append(row)
    return {"accounts": rows}


async def _forget_mail_sync(credential_id: str) -> None:
    """A disconnected mailbox keeps no saved conversations or checkpoint."""
    from hushh_mcp.services.pod_mail_sync_state import forget_mailbox
    from hushh_mcp.services.pod_owner_cloud import pod_owner_user_id

    await forget_mailbox(pod_owner_user_id(), credential_id)


async def disconnect_account(
    account_id: str,
    *,
    credential_id: str,
    consent_token: str,
    connector_id: str = "gmail",
    verifier=None,
    session=None,
    log=None,
    post=None,
) -> dict:
    from api.routes.one.pod_connectors import _hushh_id, _log, _no_store
    from hushh_mcp.services import pod_connector_connect as connect
    from hushh_mcp.services.pod_commit_log import PodLogConflict, PodLogFenced

    checked = _checked_multi_connector(connector_id)
    await admit_owner_local(
        consent_token, verifier=verifier, session=session, scope=SCOPE_POD_CONFIG
    )
    if not ACCOUNT_ID.fullmatch(account_id):
        raise HTTPException(404, detail="not found")
    held = store.active_connector_account(checked, account_id)
    if held is None:
        return {"accountId": account_id, "status": "absent", "providerRevoked": None}
    if held.credential_id != credential_id:
        raise HTTPException(409, detail={"code": "MAIL_ACCOUNT_CHANGED"})
    log = log if log is not None else _log()
    if log is None:
        raise _no_store()
    try:
        revoked = await connect.disconnect(
            log,
            hushh_id=_hushh_id(),
            connector_id=checked,
            account_id=held.account_id,
            expected_credential_id=held.credential_id,
            post=post,
        )
    except (PodLogConflict, PodLogFenced):
        raise HTTPException(409, detail={"code": "CONNECTOR_NOT_RECORDED"}) from None
    if checked == "gmail":
        await _forget_mail_sync(held.credential_id)
    current = store.active_connector_account(checked, account_id)
    return {
        "accountId": account_id,
        "status": current.status if current else "absent",
        "providerRevoked": revoked,
    }


@router.get("/{connector_id}/accounts")
async def list_route(
    connector_id: str,
    x_consent_token: Optional[str] = Header(default=None, alias="X-Consent-Token"),
    authorization: Optional[str] = Header(default=None),
) -> dict:
    checked = _checked_multi_connector(connector_id)
    door = await owner_local_door(
        x_consent_token, authorization, scope=SCOPE_POD_STATUS, held=False
    )
    return await account_inventory(connector_id=checked, **door)


@router.delete("/{connector_id}/accounts/{account_id}")
async def disconnect_route(
    connector_id: str,
    account_id: str,
    credential_id: str = Query(
        pattern=r"^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$"
    ),
    x_consent_token: Optional[str] = Header(default=None, alias="X-Consent-Token"),
    authorization: Optional[str] = Header(default=None),
) -> dict:
    checked = _checked_multi_connector(connector_id)
    door = await owner_local_door(x_consent_token, authorization, scope=SCOPE_POD_CONFIG, held=True)
    return await disconnect_account(
        account_id, connector_id=checked, credential_id=credential_id, **door
    )
