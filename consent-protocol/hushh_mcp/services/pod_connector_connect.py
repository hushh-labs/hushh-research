"""Connect, disconnect and revoke a connector login, entirely inside the owner's agent.

``connect`` takes an opened envelope (``pod_connector_credential_seal``) and, for a
Google sign-in, redeems the code with Google itself, checks who signed in and what
they granted, and records the login (``pod_connector_credentials``). Sign-in never
revokes a grant. A failed or partial authorization leaves other credentials intact.
``disconnect`` clears local
custody before awaiting revocation. ``revoke_fenced`` inventories the verified fenced
log for erasure, without appending or relying on the process's active copy.

Google revokes a *grant*, not one token: revoking any refresh token removes the app
from the person's third-party access and kills every token issued to every client
in that Google project for that account. Configured native clients in one project
therefore share one grant per account. A token is revoked only when no other live
login shares that project and account; unknown projects are treated conservatively.
After revocation, provider validation marks an exact generation ``needs_reauth``
only when Google refuses it as ``invalid_grant``. A fresh authorization survives.

Every refusal is ``ConnectRefused(code)``. No code, token, verifier or secret reaches
a log line or a response.
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
import time
from collections.abc import Awaitable, Callable
from dataclasses import replace
from functools import partial
from typing import Any, Iterable, Mapping, Optional

from hushh_mcp.services import pod_connector_credentials as store
from hushh_mcp.services import pod_google_oauth as google
from hushh_mcp.services.pod_connector_credential_seal import (
    CONNECTOR_SCOPES,
    GOOGLE_OWNER_CLIENT,
    KIND_AUTHORIZATION_CODE,
    KIND_MCP_OAUTH,
    PROVIDER_GOOGLE,
    REFRESH_TOKEN_MISSING,
    OpenedConnectorCredential,
)
from hushh_mcp.services.pod_connector_tokens import (
    NEEDS_REAUTH,
    SCOPE_NOT_GRANTED,
    ConnectorTokenError,
    google_token_source,
)

logger = logging.getLogger(__name__)

CODE_REFUSED = "CODE_REFUSED"
PROVIDER_UNREACHABLE = "PROVIDER_UNREACHABLE"
ACCOUNT_UNVERIFIED = "ACCOUNT_UNVERIFIED"
OWNER_CLIENT_MISSING = "OWNER_CLIENT_MISSING"


class ConnectRefused(ValueError):
    """The login was not kept. ``code`` is the whole explanation."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


def _owner_client_secret(opened: OpenedConnectorCredential, held: dict) -> Optional[str]:
    if opened.client_profile != "owner_client":
        return None
    owner = held.get(GOOGLE_OWNER_CLIENT)
    if owner is None or owner.client_id != opened.client_id or not owner.client_secret:
        raise ConnectRefused(OWNER_CLIENT_MISSING)
    return str(owner.client_secret)


def _live_on_grant(
    held: Mapping[str, store.ConnectorCredential],
    client_id: str,
    subject: Optional[str],
    *,
    excluding: Iterable[str] = (),
) -> list[store.ConnectorCredential]:
    """Live logins on (project, account), conservatively including unknown projects."""
    skip = set(excluding)
    project = google.oauth_project_id(client_id)
    return [
        credential
        for name, credential in held.items()
        if name not in skip
        and credential.provider == PROVIDER_GOOGLE
        and credential.status == store.STATUS_CONNECTED
        and credential.refresh_token
        and (
            credential.client_id == client_id
            or project is None
            or google.oauth_project_id(credential.client_id) in {None, project}
        )
        and (subject is None or credential.account_subject == subject)
    ]


async def _mark_grant_lost(
    log: Any,
    *,
    hushh_id: str,
    client_id: str,
    subject: Optional[str],
    excluding: Iterable[str],
    post: Any = None,
) -> None:
    """After revocation, verify exact siblings; a fresh grant may already exist."""
    try:
        held, _floors = await store.read_connector_credentials(log, hushh_id=hushh_id)
    except Exception as exc:  # noqa: BLE001 - a revocation already happened; never mask it
        logger.warning("pod_connector_connect.sibling_read_failed reason=%s", type(exc).__name__)
        return
    siblings = _live_on_grant(held, client_id, subject, excluding=excluding)
    source = google_token_source()
    for sibling in siblings:
        source.forget(sibling.connector_id)
    for sibling in siblings:
        try:
            await source.validate_current(sibling, post=post)
        except ConnectorTokenError as exc:
            if exc.code != NEEDS_REAUTH:
                logger.warning("pod_connector_connect.sibling_validation_unavailable")
        except Exception as exc:  # noqa: BLE001 - its next refresh flips it anyway
            logger.warning(
                "pod_connector_connect.sibling_mark_failed reason=%s", type(exc).__name__
            )


async def _revoke_unless_shared(
    log: Any,
    *,
    hushh_id: str,
    token: Optional[str],
    client_id: str,
    subject: Optional[str],
    excluding: Iterable[str] = (),
    post: Any = None,
) -> Optional[bool]:
    """Revoke ``token``'s grant at Google unless a live login here still uses it.

    None for a known shared grant or no token; False when sibling custody could not
    be checked or the provider did not confirm. A working login is never killed on
    a guess, and an unavailable check is never reported as known sharing.
    """
    if not token:
        return None
    excluded = tuple(excluding)
    try:
        held, _floors = await store.read_connector_credentials(log, hushh_id=hushh_id)
    except Exception as exc:  # noqa: BLE001 - unknown siblings: do not revoke on a guess
        logger.warning("pod_connector_connect.grant_check_failed reason=%s", type(exc).__name__)
        return False
    if _live_on_grant(held, client_id, subject, excluding=excluded):
        logger.info("pod_connector_connect.revoke_skipped_shared_grant")
        return None
    revoked = await google.revoke(token, post=post)
    if not revoked:
        logger.warning("pod_connector_connect.revoke_unconfirmed")
        return False
    await _mark_grant_lost(
        log, hushh_id=hushh_id, client_id=client_id, subject=subject, excluding=(), post=post
    )
    return True


async def _redeem(
    *,
    opened: OpenedConnectorCredential,
    client_secret: Optional[str],
    post: Any,
) -> tuple[str, tuple[str, ...], str, str]:
    """Redeem a code without changing any existing Google grant."""
    client_id = str(opened.client_id)
    try:
        grant = await google.redeem_code(
            client_id=client_id,
            code=str(opened.code),
            code_verifier=opened.code_verifier or "",
            redirect_uri=str(opened.redirect_uri),
            client_secret=client_secret,
            post=(
                partial(google.hosted_web_oauth_exchange, connector=opened.connector_id)
                if opened.client_profile in {"hussh_web", "hussh_uat_mail_web"}
                else post
            ),
        )
    except google.GoogleOAuthError as exc:
        if exc.code in (google.PROVIDER_UNREACHABLE, google.GOOGLE_SCOPE_CONFLICT):
            raise ConnectRefused(exc.code) from None
        raise ConnectRefused(CODE_REFUSED) from None
    try:
        subject = google.id_token_subject(grant.id_token, client_id=client_id)
        email = google.id_token_email(grant.id_token, client_id=client_id)
    except google.GoogleOAuthError:
        raise ConnectRefused(ACCOUNT_UNVERIFIED) from None
    if not grant.refresh_token:
        raise ConnectRefused(REFRESH_TOKEN_MISSING)
    return subject, grant.scopes, grant.refresh_token, email


def google_login_constraints(
    pod_id: str, service: str, subject_digest: str, scopes: Iterable[str]
) -> dict[str, Any]:
    """Bind the account comparison to one serving Pod and one Google service."""
    permissions = set(scopes)
    return {
        "status": "connected",
        "accountProof": hashlib.sha256(f"{pod_id}:{service}:{subject_digest}".encode()).hexdigest(),
        "levels": [
            level
            for level, choices in CONNECTOR_SCOPES[service].items()
            if any(permissions.issuperset(group) for group in choices)
        ],
    }


async def _protect_bridged_login(
    hushh_id: str,
    opened: OpenedConnectorCredential,
    held: Mapping[str, store.ConnectorCredential],
    subject: str,
    granted: tuple[str, ...],
) -> None:
    """A first local login hides the default broker login, including a first Add."""
    from hushh_mcp.services.pod_hub_client import PodHubUnavailable, get_pod_hub_client
    from hushh_mcp.services.pod_owner_cloud import hosted_ace_runtime, owner_cloud_agent

    service = opened.connector_id
    if (
        service == "contacts"
        or owner_cloud_agent()
        or not hosted_ace_runtime()
        or any(item.connector_id == service for item in held.values())
    ):
        return
    kept = store.verified_google_scopes(opened, granted, None)
    try:
        async with asyncio.timeout(6):
            prior = await asyncio.to_thread(
                get_pod_hub_client(timeout_seconds=5).broker_google_connector_token,
                service=service,
                action="sign_in_check",
            )
    except (PodHubUnavailable, TimeoutError):
        raise ConnectRefused("GOOGLE_TRANSITION_UNAVAILABLE") from None
    if prior == {"status": "absent"}:
        return
    if prior == {"status": "additional_calendars"}:
        raise ConnectRefused("GOOGLE_TRANSITION_ADDITIONAL_CALENDARS")
    proposed = google_login_constraints(
        hushh_id, service, hashlib.sha256(subject.encode()).hexdigest(), kept
    )
    if not isinstance(prior, dict) or set(prior) != set(proposed):
        raise ConnectRefused("GOOGLE_TRANSITION_UNAVAILABLE")
    selected_files = service == "drive" and prior["status"] == "selected" and prior["levels"] == []
    if not selected_files and (
        prior["status"] != "connected"
        or not isinstance(prior["levels"], list)
        or not 1 <= len(prior["levels"]) <= len(CONNECTOR_SCOPES[service])
        or "read" not in prior["levels"]
    ):
        raise ConnectRefused("GOOGLE_TRANSITION_UNAVAILABLE")
    if proposed["accountProof"] != prior["accountProof"]:
        raise ConnectRefused("MAIL_ACCOUNT_MISMATCH")
    if any(level not in proposed["levels"] for level in prior["levels"]):
        raise ConnectRefused(SCOPE_NOT_GRANTED)


async def _connect_google_code(
    log: Any,
    *,
    hushh_id: str,
    opened: OpenedConnectorCredential,
    post: Any,
    before_save: Callable[[], Awaitable[None]] | None,
    held: dict[str, store.ConnectorCredential],
    prepared_at_ms: int | None = None,
) -> store.ConnectorCredential:
    secret = _owner_client_secret(opened, held)
    if opened.client_profile != "owner_client":
        try:
            google.validate_native_client(
                str(opened.client_profile), str(opened.client_id), str(opened.redirect_uri)
            )
        except google.GoogleOAuthError:
            raise ConnectRefused(google.CLIENT_PROFILE_UNSUPPORTED) from None
    subject, granted, refresh_token, email = await _redeem(
        opened=opened, client_secret=secret, post=post
    )
    await _protect_bridged_login(hushh_id, opened, held, subject, granted)
    if before_save is not None:
        await before_save()
    recorded = await store.record_connector_credential(
        log,
        hushh_id=hushh_id,
        opened=opened,
        account_subject=subject,
        granted_scopes=granted,
        refresh_token=refresh_token,
        account_email=email,
        expected_credentials=held,
        prepared_at_ms=prepared_at_ms,
    )
    google_token_source().forget(opened.connector_id, account_id=recorded.account_id)
    return recorded


async def connect(
    log: Any,
    *,
    hushh_id: str,
    opened: OpenedConnectorCredential,
    post: Any = None,
    before_save: Callable[[], Awaitable[None]] | None = None,
    held: dict[str, store.ConnectorCredential] | None = None,
    prepared_at_ms: int | None = None,
) -> store.ConnectorCredential:
    """Redeem a code, recheck authority and record the verified login."""
    if opened.kind == KIND_AUTHORIZATION_CODE:
        if held is None:
            held, _ = await store.read_connector_credentials(log, hushh_id=hushh_id)
        return await _connect_google_code(
            log,
            hushh_id=hushh_id,
            opened=opened,
            post=post,
            before_save=before_save,
            held=held,
            prepared_at_ms=prepared_at_ms,
        )
    if opened.kind == KIND_MCP_OAUTH:
        mcp = dict(opened.mcp or {})
        refresh_token = str(mcp.pop("refreshToken", "") or "")
        if not refresh_token:
            raise ConnectRefused(REFRESH_TOKEN_MISSING)
        return await store.record_connector_credential(
            log,
            hushh_id=hushh_id,
            opened=replace(opened, mcp=mcp),
            account_subject=str(mcp.get("issuer") or ""),
            granted_scopes=opened.scopes,
            refresh_token=refresh_token,
        )
    # ``owner_client``: the owner's own Google client, kept for their sign-ins.
    return await store.record_connector_credential(
        log,
        hushh_id=hushh_id,
        opened=opened,
        account_subject="",
        granted_scopes=(),
        refresh_token="",
    )


async def disconnect(
    log: Any,
    *,
    hushh_id: str,
    connector_id: str,
    post: Any = None,
    account_id: str = "",
    expected_credential_id: Optional[str] = None,
) -> Optional[bool]:
    """Clear local custody, then revoke at Google when no connector shares the grant.

    True or False when this was the grant's last login here (whether Google confirmed);
    None when the grant is still used by another connector (only cleared here) or the
    login is not a Google one. The agent stops using the login even when Google cannot
    be reached, and says so, so the app can tell the person to remove access in their
    Google account.
    """
    # Stop local use durably before awaiting a provider. Clearing after the revoke
    # could delete a new login that landed while Google was answering.
    credential = await store.clear_connector_credential(
        log,
        hushh_id=hushh_id,
        connector_id=connector_id,
        account_id=account_id,
        expected_credential_id=expected_credential_id,
    )
    google_token_source().forget(connector_id, account_id=account_id)
    if credential is not None and connector_id == "gmail":
        from hushh_mcp.services.pod_mail_sync_state import forget_mailbox
        from hushh_mcp.services.pod_owner_cloud import pod_owner_user_id

        # Only a successful clear removes a ledger. A reconnect that beat a stale clear keeps it.
        await forget_mailbox(pod_owner_user_id(), credential.gmail_mailbox_id)
    revoked: Optional[bool] = None
    if credential is not None and credential.provider == PROVIDER_GOOGLE:
        revoked = await _revoke_unless_shared(
            log,
            hushh_id=hushh_id,
            token=credential.refresh_token,
            client_id=credential.client_id,
            subject=credential.account_subject,
            post=post,
        )
    return revoked


REVOKE_UNAVAILABLE = "unavailable"
_MAX_ERASURE_CONNECTORS = 128
_MAX_ERASURE_TOKEN_CANDIDATES = 4096
_REVOCATION_BUDGET_S = 15.0


async def revoke_fenced(
    log: Any, *, owner_id: str, attempt_id: str, hushh_id: str, post: Any = None
) -> dict[str, Any]:
    """Inventory and revoke behind the authenticated fence, without any log writes.

    The caller records these provider receipts before destroying the wrapped key.
    Local erasure and external revocation are independent outcomes. No credential
    or account identifier leaves this function; failures are explicit counts.
    """
    grants: dict[tuple[str, str, str], dict[str, None]] = {}
    seen: set[str] = set()
    candidates = 0

    def collect(record: dict[str, Any]) -> None:
        nonlocal candidates
        if record.get("kind") not in store.CREDENTIAL_RECORD_KINDS | store.CREDENTIAL_CLEARED_KINDS:
            return
        payload = record.get("payload")
        if not isinstance(payload, Mapping) or payload.get("hushh_id") != hushh_id:
            return
        name = payload.get("connectorId")
        if not isinstance(name, str) or not name:
            raise ValueError("connector inventory has an invalid id")
        seen.add(name)
        if len(seen) > _MAX_ERASURE_CONNECTORS:
            raise ValueError("connector inventory exceeds its bound")
        if record["kind"] in store.CREDENTIAL_CLEARED_KINDS:
            # A failed disconnect clears local use before Google answers. Its
            # earlier sealed credential must remain in the revocation inventory.
            return
        credential = store._from_payload(payload)
        if credential is None:
            raise ValueError("connector inventory has an invalid record")
        google_token_source().forget(credential.connector_id)
        if not credential.refresh_token:
            return
        project = google.oauth_project_id(credential.client_id) or credential.client_id
        key = (credential.provider, project, credential.account_subject)
        tokens = grants.setdefault(key, {})
        if len(grants) > _MAX_ERASURE_CONNECTORS:
            raise ValueError("grant inventory exceeds its bound")
        if credential.refresh_token not in tokens:
            candidates += 1
            if candidates > _MAX_ERASURE_TOKEN_CANDIDATES:
                raise ValueError("grant token inventory exceeds its bound")
            tokens[credential.refresh_token] = None

    try:
        if not hushh_id or owner_id != hushh_id:
            raise ValueError("connector owner mismatch")
        await log.fold_fenced(owner_id=owner_id, attempt_id=attempt_id, visit_reverse=collect)
    except Exception as exc:  # noqa: BLE001 - erasure receipts never expose sealed history
        logger.warning(
            "pod_connector_connect.erasure_inventory_unavailable reason=%s", type(exc).__name__
        )
        return {"revoked": 0, "unrevoked": 0, "unavailable": 1, "receipts": []}
    semaphore = asyncio.Semaphore(4)
    deadline = time.monotonic() + _REVOCATION_BUDGET_S
    results = await asyncio.gather(
        *(
            _revoke_bounded(list(tokens), post, deadline, semaphore)
            if key[0] == PROVIDER_GOOGLE
            else _unconfirmed()
            for key, tokens in grants.items()
        )
    )
    receipts = [
        {
            "provider": "google" if key[0] == PROVIDER_GOOGLE else "mcp",
            "grantDigest": hashlib.sha256("\0".join(key).encode()).hexdigest(),
            "outcome": "confirmed" if confirmed else "unconfirmed",
        }
        for key, confirmed in zip(grants, results, strict=True)
    ]
    revoked = sum(results)
    return {
        "revoked": revoked,
        "unrevoked": len(results) - revoked,
        "unavailable": 0,
        "receipts": receipts,
    }


async def _unconfirmed() -> bool:
    return False


async def _revoke_bounded(
    tokens: list[str], post: Any, deadline: float, semaphore: asyncio.Semaphore
) -> bool:
    """Provider outages consume at most one shared budget before local key erasure."""
    async with semaphore:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return False
        try:
            return await asyncio.wait_for(_revoke_first(tokens, post), timeout=remaining)
        except TimeoutError:
            return False


async def revoke_all(post: Any = None) -> dict[str, int]:
    """Erasure's pre-step: revoke every Google grant this agent holds, once per grant.

    ``{"revoked", "unrevoked", "unavailable"}``: ``unavailable`` is 1 when the logins
    could not be read at all, so the caller records that grants may still be live
    instead of reading two zeros as "nothing to revoke".
    """
    try:
        held = [store.active_connector_credential(name) for name in store.held_connector_ids()]
    except store.ConnectorCredentialsUnavailable:
        logger.warning("pod_connector_connect.revoke_all_unavailable")
        return {"revoked": 0, "unrevoked": 0, REVOKE_UNAVAILABLE: 1}
    grants: dict[tuple[str, str], list[str]] = {}
    for credential in held:
        if credential is None or credential.provider != PROVIDER_GOOGLE:
            continue
        google_token_source().forget(credential.connector_id)
        if credential.refresh_token:
            key = (
                google.oauth_project_id(credential.client_id) or credential.client_id,
                credential.account_subject,
            )
            grants.setdefault(key, []).append(credential.refresh_token)
    revoked = unrevoked = 0
    for tokens in grants.values():
        if await _revoke_first(tokens, post):
            revoked += 1
        else:
            unrevoked += 1
    return {"revoked": revoked, "unrevoked": unrevoked, REVOKE_UNAVAILABLE: 0}


async def _revoke_first(tokens: list[str], post: Any) -> bool:
    """A missing stale token cannot confirm revocation of another live token."""
    all_absent = bool(tokens)
    for token in dict.fromkeys(tokens):
        outcome = await google.revoke_outcome(token, post=post)
        if outcome == "grant_revoked":
            return True
        if outcome != "token_absent":
            all_absent = False
    return all_absent


__all__ = [
    "ACCOUNT_UNVERIFIED",
    "CODE_REFUSED",
    "OWNER_CLIENT_MISSING",
    "PROVIDER_UNREACHABLE",
    "REVOKE_UNAVAILABLE",
    "SCOPE_NOT_GRANTED",
    "ConnectRefused",
    "connect",
    "disconnect",
    "google_login_constraints",
    "revoke_all",
    "revoke_fenced",
]
