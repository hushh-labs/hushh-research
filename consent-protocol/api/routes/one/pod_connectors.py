"""The owner's connector doors in the private pod: connect, read, disconnect.

``PUT /api/one/pod/connectors/{connector_id}`` takes a sealed connector login
(``pod_connector_credential_seal``), opens it with this pod's own key, redeems a
Google code with Google itself (PKCE, no secret for Hussh's native clients), checks
who signed in and what they granted, and records the login in the pod's sealed log
(``pod_connector_connect``). ``DELETE`` clears the login before any provider
revocation. ``GET`` answers one status word: ``connected``, ``needs_reauth`` or ``absent``.

Only the owner's own door opens these (``pod_owner_door``): this pod's app-role
session, never a hub-relayed consent token, because anyone holding the pod's public
key can seal a login, and a hub-admitted write could file someone else's account as
the owner's Gmail. Admission is settled before the body is read, so an unadmitted
caller learns nothing about an envelope. A disabled pod answers 404 first.

Fenced crypto-erasure inventories grants before destroying the log key and records
provider confirmation separately from local erasure. Unavailable revocation does
not prevent local erasure and is never reported as provider completion.

``DELETE`` answers ``providerRevoked: null`` when another connector still signs in
through the same Google grant: Google revokes whole grants, so that login is only
cleared here and the grant stays for the connectors still using it.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import time
from typing import Any, Awaitable, Callable, Optional
from weakref import WeakKeyDictionary

from fastapi import APIRouter, Header, HTTPException, Request
from fastapi.responses import JSONResponse

from api.routes.one.pod_mail_accounts import router as mail_accounts_router
from api.routes.one.pod_mail_receipts import router as mail_receipts_router
from api.routes.one.pod_owner_door import admit_owner_local, owner_local_door
from hushh_mcp.services.pod_commit_log import PodLogConflict, PodLogFenced

logger = logging.getLogger(__name__)

_HEAL_RELOAD_COOLDOWN_S = 5.0
_HEAL_RELOAD_LOCKS: WeakKeyDictionary[asyncio.AbstractEventLoop, asyncio.Lock] = WeakKeyDictionary()
_LAST_HEAL_RELOAD_AT = 0.0


async def _heal_connector_credentials_once(store: Any, log: Any) -> None:
    """Single-flight bounded heal reload so transient blips cannot cause a 2x reload storm."""
    global _LAST_HEAL_RELOAD_AT
    loop = asyncio.get_running_loop()
    lock = _HEAL_RELOAD_LOCKS.get(loop)
    if lock is None:
        lock = asyncio.Lock()
        _HEAL_RELOAD_LOCKS[loop] = lock
    async with lock:
        now = time.monotonic()
        if log is None and now - _LAST_HEAL_RELOAD_AT < _HEAL_RELOAD_COOLDOWN_S:
            return
        await store.load_connector_credentials(log)
        if log is None:
            _LAST_HEAL_RELOAD_AT = time.monotonic()


router = APIRouter(prefix="/api/one/pod", tags=["personal-agent"])
router.include_router(mail_accounts_router)
router.include_router(mail_receipts_router)

#: A sealed login is a few kilobytes at most; anything far larger is not one.
_MAX_BODY_BYTES = 32 * 1024


def _refused(code: str) -> JSONResponse:
    """The typed 422 the app explains. Nothing about the envelope rides along."""
    return JSONResponse(status_code=422, content={"code": code})


def _log() -> Any:
    from hushh_mcp.services.pod_memory_service import _resolve_log  # noqa: PLC0415

    return _resolve_log()


def _hushh_id() -> str:
    return (os.environ.get("HUSSH_ID") or "").strip()


def _no_store() -> HTTPException:
    return HTTPException(status_code=503, detail={"code": "CONNECTOR_STORE_UNAVAILABLE"})


async def _envelope(request: Request) -> Any:
    body = await request.body()
    if not body or len(body) > _MAX_BODY_BYTES:
        return None
    try:
        return json.loads(body)
    except ValueError:
        return None


async def _admit(consent_token: str, verifier: Any, session: Optional[dict], scope: str) -> None:
    await admit_owner_local(consent_token, verifier=verifier, session=session, scope=scope)


async def _verify_google_save(
    log: Any, hushh_id: str, opened: Any, recorded: Any, authority: dict
) -> None:
    """Prove the exact login is still durable, including on a cleanup retry."""
    from hushh_mcp.services import pod_connector_credentials as store
    from hushh_mcp.services.google_connector_transition import TransitionRefused
    from hushh_mcp.services.pod_mail_accounts import public_account_id

    await _admit(**authority)
    target = (opened.mail_account or {}).get("accountId")
    if (
        (target and public_account_id(recorded) != target)
        or (opened.mail_account is None and recorded.account_id)
        or not await store.google_login_is_current(log, hushh_id=hushh_id, recorded=recorded)
    ):
        raise TransitionRefused("GOOGLE_TRANSITION_CONNECTION_CHANGED")
    store.verified_google_scopes(opened, recorded.granted_scopes, recorded)


async def run_connector_put(
    connector_id: str,
    *,
    envelope: Any = None,
    read_envelope: Optional[Callable[[], Awaitable[Any]]] = None,
    consent_token: str,
    verifier: Any = None,
    session: Optional[dict] = None,
    log: Any = None,
    post: Any = None,
    now_ms: Optional[int] = None,
) -> Any:
    """Admit, open, redeem, check, record. Nothing is kept unless every step passed."""
    from hushh_mcp.services import pod_connector_connect as connect  # noqa: PLC0415
    from hushh_mcp.services import pod_connector_credentials as store  # noqa: PLC0415
    from hushh_mcp.services.google_connector_transition import (  # noqa: PLC0415
        TransitionRefused,
        pod_transition,
    )
    from hushh_mcp.services.pod_connector_credential_seal import (  # noqa: PLC0415
        KIND_AUTHORIZATION_CODE,
        STALE_CREDENTIAL,
        ConnectorCredentialRefused,
        open_connector_credential,
    )
    from hushh_mcp.services.pod_owner_cloud import (  # noqa: PLC0415
        hosted_ace_runtime,
        owner_cloud_agent,
    )
    from hushh_mcp.services.pod_self_registration import pod_keypair  # noqa: PLC0415
    from hushh_mcp.services.pod_session_authority import SCOPE_POD_CONFIG  # noqa: PLC0415

    await _admit(consent_token, verifier, session, SCOPE_POD_CONFIG)
    if connector_id == "contacts" and hosted_ace_runtime() and not owner_cloud_agent():
        return _refused("CONTACTS_OWNER_CLOUD_ONLY")
    if read_envelope is not None:
        envelope = await read_envelope()
    transition = None
    if isinstance(envelope, dict) and set(envelope) == {"envelope", "transition"}:
        transition, envelope = envelope["transition"], envelope["envelope"]
    log = log if log is not None else _log()
    if log is None:
        raise _no_store()
    hushh_id = _hushh_id()
    keypair = pod_keypair()
    try:
        held, floors, disconnected_at_ms = await store.read_sign_in_snapshot(
            log, hushh_id=hushh_id, connector_id=connector_id
        )
        opened = open_connector_credential(
            envelope,
            pod_private_key=keypair.private_key,
            hushh_id=hushh_id,
            pod_key_id=keypair.key_id,
            connector_id=connector_id,
            now_ms=now_ms if now_ms is not None else int(time.time() * 1000),
            floor_issued_at_ms=0,
        )
        native = opened.kind == KIND_AUTHORIZATION_CODE and opened.client_profile in {
            "hussh_ios",
            "hussh_android",
            "hussh_web",
            "hussh_uat_mail_web",
        }
        authority = dict(
            consent_token=consent_token, verifier=verifier, session=session, scope=SCOPE_POD_CONFIG
        )
        current = next(
            (
                item
                for item in held.values()
                if item.connector_id == connector_id and item.credential_id == opened.credential_id
            ),
            None,
        )
        cleanup_only = (
            native
            and current is not None
            and current.status == store.STATUS_CONNECTED
            and current.credential_id == opened.credential_id
            and current.issued_at_ms == opened.issued_at_ms
            and current.client_profile == opened.client_profile
            and current.client_id == opened.client_id
        )
        if opened.issued_at_ms <= floors.get(connector_id, 0) and not cleanup_only:
            raise ConnectorCredentialRefused(STALE_CREDENTIAL)

        prepared_at_ms: int | None = None

        async def check_authority() -> None:
            nonlocal prepared_at_ms
            if native:
                admission = await pod_transition(
                    "admit", transition, opened, pod_key_id=keypair.key_id
                )
                started = admission["preparedAtMs"]
                if started <= disconnected_at_ms or prepared_at_ms not in (None, started):
                    raise ConnectorCredentialRefused(STALE_CREDENTIAL)
                prepared_at_ms = started
            if opened.kind == KIND_AUTHORIZATION_CODE and not await store.ensure_loaded(log):
                raise _no_store()
            await _admit(**authority)

        if cleanup_only and current is not None:
            recorded = current
        else:
            if native:
                await check_authority()
            elif opened.kind == KIND_AUTHORIZATION_CODE:
                prepared_at_ms = opened.issued_at_ms
                if prepared_at_ms <= disconnected_at_ms:
                    raise ConnectorCredentialRefused(STALE_CREDENTIAL)
            recorded = await connect.connect(
                log,
                hushh_id=hushh_id,
                opened=opened,
                post=post,
                before_save=check_authority,
                held=held,
                prepared_at_ms=prepared_at_ms,
            )
        cleanup_confirmed = True
        if native:
            await _verify_google_save(log, hushh_id, opened, recorded, authority)
            try:
                await pod_transition("complete", transition, opened, pod_key_id=keypair.key_id)
            except TransitionRefused:
                # Retry with this envelope without consuming a second authorization code.
                cleanup_confirmed = False
        if opened.kind == KIND_AUTHORIZATION_CODE:
            await _verify_google_save(log, hushh_id, opened, recorded, authority)
        result = await _connection_result(recorded, opened, cleanup_confirmed)
        if cleanup_confirmed and connector_id == "gmail":
            # Starting the watch may have refreshed, rejected or replaced the login.
            await _verify_google_save(log, hushh_id, opened, recorded, authority)
    except TransitionRefused as exc:
        return JSONResponse(status_code=exc.status, content={"code": exc.code})
    except store.MailAccountAlreadyConnected as exc:
        # The slot was matched against Google's verified subject in the owner's sealed log.
        duplicate: dict[str, Any] = {"code": exc.code, "accountId": exc.account_id}
        return JSONResponse(
            status_code=422,
            content=duplicate,
            headers={"Cache-Control": "no-store"},
        )
    except (ConnectorCredentialRefused, connect.ConnectRefused) as exc:
        logger.info("pod_connectors.refused code=%s", exc.code)
        return _refused(exc.code)
    except (PodLogConflict, PodLogFenced):
        raise HTTPException(status_code=409, detail={"code": "CONNECTOR_NOT_RECORDED"}) from None
    except store.ConnectorCredentialsUnavailable:
        raise _no_store() from None
    logger.info("pod_connectors.connected connector=%s", recorded.connector_id)
    return result


async def _connection_result(recorded: Any, opened: Any, cleanup_confirmed: bool) -> dict:
    from hushh_mcp.services.pod_connector_credential_seal import GOOGLE_CONNECTORS

    result = {"connectorId": recorded.connector_id, "status": recorded.status}
    if recorded.connector_id in GOOGLE_CONNECTORS and opened.mail_account is not None:
        from hushh_mcp.services.pod_mail_accounts import public_account_id

        result["accountId"] = public_account_id(recorded)
    if not cleanup_confirmed:
        result["legacyCleanup"] = "unconfirmed"
    elif recorded.connector_id == "gmail":
        from hushh_mcp.services.pod_gmail_doorbell import arm_watch_after_connect

        # A notification cannot precede confirmed custody transition. Failure
        # leaves the connection intact; authenticated maintenance retries watch.
        await arm_watch_after_connect(account_id=recorded.account_id)
    return result


async def run_connector_delete(
    connector_id: str,
    *,
    consent_token: str,
    verifier: Any = None,
    session: Optional[dict] = None,
    log: Any = None,
    post: Any = None,
) -> dict:
    """Clear local access, then revoke an unshared grant and report confirmation."""
    from hushh_mcp.services import pod_connector_connect as connect  # noqa: PLC0415
    from hushh_mcp.services import pod_connector_credentials as store  # noqa: PLC0415
    from hushh_mcp.services.pod_session_authority import SCOPE_POD_CONFIG  # noqa: PLC0415

    await _admit(consent_token, verifier, session, SCOPE_POD_CONFIG)
    log = log if log is not None else _log()
    if log is None:
        raise _no_store()
    try:
        revoked = await connect.disconnect(
            log, hushh_id=_hushh_id(), connector_id=connector_id, post=post
        )
    except (PodLogConflict, PodLogFenced):
        raise HTTPException(status_code=409, detail={"code": "CONNECTOR_NOT_RECORDED"}) from None
    logger.info("pod_connectors.cleared connector=%s provider_revoked=%s", connector_id, revoked)
    store.clear_hub_bridged_credential_cache(connector_id)
    if connector_id == "calendar":
        from hushh_mcp.services.calendar_read_runtime import (  # noqa: PLC0415
            invalidate_calendar_reads,
        )
        from hushh_mcp.services.pod_owner_cloud import pod_owner_user_id  # noqa: PLC0415

        owner_uid = pod_owner_user_id()
        if owner_uid:
            invalidate_calendar_reads(owner_uid)
    # Provider revocation yielded: a concurrently approved new login must remain
    # visible rather than reporting the old disconnected credential as current.
    held = await store.read_login(store.active_connector_credential, connector_id)
    return {
        "connectorId": connector_id,
        "status": held.status if held else store.STATUS_ABSENT,
        "providerRevoked": revoked,
    }


async def run_connector_get(
    connector_id: str,
    *,
    consent_token: str,
    verifier: Any = None,
    session: Optional[dict] = None,
    log: Any = None,
) -> dict:
    """One status word. Never a token, a subject or a scope."""
    from hushh_mcp.services import pod_connector_credentials as store  # noqa: PLC0415
    from hushh_mcp.services.pod_session_authority import SCOPE_POD_STATUS  # noqa: PLC0415

    await _admit(consent_token, verifier, session, SCOPE_POD_STATUS)
    try:
        held = await store.read_login(store.active_connector_credential, connector_id)
        if held is None and connector_id != "calendar":
            extras = store.connector_account_credentials(connector_id)
            held = next(
                (
                    item
                    for item in extras
                    if store.effective_credential_status(item) == store.STATUS_CONNECTED
                ),
                extras[0] if extras else None,
            )
    except store.ConnectorCredentialsUnavailable:
        await _heal_connector_credentials_once(store, log)  # single-flight heal on read
        try:
            held = await store.read_login(store.active_connector_credential, connector_id)
            if held is None and connector_id != "calendar":
                extras = store.connector_account_credentials(connector_id)
                held = next(
                    (
                        item
                        for item in extras
                        if store.effective_credential_status(item) == store.STATUS_CONNECTED
                    ),
                    extras[0] if extras else None,
                )
        except store.ConnectorCredentialsUnavailable:
            raise HTTPException(
                status_code=503, detail={"code": "CONNECTOR_CREDENTIALS_UNAVAILABLE"}
            ) from None
    from hushh_mcp.services import pod_google_oauth as google  # noqa: PLC0415
    from hushh_mcp.services.pod_connector_credential_seal import (  # noqa: PLC0415
        HOSTED_WEB_GOOGLE_CONNECTORS,
    )
    from hushh_mcp.services.pod_owner_cloud import hosted_ace_runtime  # noqa: PLC0415

    unsupported_count = 0
    if connector_id == "calendar":
        from hushh_mcp.services.pod_google_connections import PodGoogleConnections
        from hushh_mcp.services.pod_owner_cloud import pod_owner_user_id

        local = store.connector_account_credentials(connector_id)
        unsupported_count = sum(bool(item.account_id) for item in local)
        if not local and PodGoogleConnections._hosted_ace_brokered():
            from hushh_mcp.services.google_connection_contract import GoogleConnectionError

            try:
                inventory = await PodGoogleConnections().calendar_accounts_status(
                    user_id=pod_owner_user_id()
                )
            except GoogleConnectionError:
                raise HTTPException(
                    status_code=503, detail={"code": "CALENDAR_ACCOUNTS_UNAVAILABLE"}
                ) from None
            unsupported_count = sum(
                item.get("account_id") != "default" for item in inventory["accounts"]
            )
    browser = {}
    if connector_id in HOSTED_WEB_GOOGLE_CONNECTORS and hosted_ace_runtime():
        client_id = await google.ready_browser_web_client("hussh_web")
        if client_id is None and connector_id == "gmail" and os.getenv("HUSHH_DEPLOY_ENV") == "uat":
            client_id = await google.ready_mail_web_client()
        browser["browserClientId"] = client_id
    # The owner's own Google address, so Calendar can name the connected account.
    # Calendar only: the owner session already reads this account's events.
    held_status = store.effective_credential_status(held)
    account = (
        {"accountEmail": held.account_email}
        if connector_id == "calendar"
        and held is not None
        and held_status == store.STATUS_CONNECTED
        and held.account_email
        else {}
    )
    return {
        "connectorId": connector_id,
        "status": held_status,
        **account,
        **({"unsupportedAccountCount": unsupported_count} if unsupported_count else {}),
        **browser,
        **store.connector_permissions(held, connector_id=connector_id),
    }


_CONNECTOR_PATH = "/connectors/{connector_id}"
_CONNECTOR_ID = r"^[a-z][a-z0-9_-]{0,63}$"


def _checked(connector_id: str) -> str:
    import re  # noqa: PLC0415

    if not re.fullmatch(_CONNECTOR_ID, connector_id or ""):
        raise HTTPException(status_code=404, detail="not found")
    return connector_id


@router.put(_CONNECTOR_PATH)
async def pod_connector_put_route(
    connector_id: str,
    request: Request,
    x_consent_token: Optional[str] = Header(default=None, alias="X-Consent-Token"),
    authorization: Optional[str] = Header(default=None),
) -> Any:
    from hushh_mcp.services.pod_session_authority import SCOPE_POD_CONFIG  # noqa: PLC0415

    door = await owner_local_door(x_consent_token, authorization, scope=SCOPE_POD_CONFIG, held=True)
    return await run_connector_put(
        _checked(connector_id), read_envelope=lambda: _envelope(request), **door
    )


@router.delete(_CONNECTOR_PATH)
async def pod_connector_delete_route(
    connector_id: str,
    x_consent_token: Optional[str] = Header(default=None, alias="X-Consent-Token"),
    authorization: Optional[str] = Header(default=None),
) -> dict:
    from hushh_mcp.services.pod_session_authority import SCOPE_POD_CONFIG  # noqa: PLC0415

    door = await owner_local_door(x_consent_token, authorization, scope=SCOPE_POD_CONFIG, held=True)
    return await run_connector_delete(_checked(connector_id), **door)


@router.get(_CONNECTOR_PATH)
async def pod_connector_get_route(
    connector_id: str,
    x_consent_token: Optional[str] = Header(default=None, alias="X-Consent-Token"),
    authorization: Optional[str] = Header(default=None),
) -> dict:
    from hushh_mcp.services.pod_session_authority import SCOPE_POD_STATUS  # noqa: PLC0415

    door = await owner_local_door(
        x_consent_token, authorization, scope=SCOPE_POD_STATUS, held=False
    )
    return await run_connector_get(_checked(connector_id), **door)


__all__ = [
    "router",
    "run_connector_delete",
    "run_connector_get",
    "run_connector_put",
]
