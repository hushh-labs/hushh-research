"""The owner's connector logins, held by their own agent and nowhere else.

The agent redeems a sealed sign-in (``pod_connector_credential_seal``) with the
provider itself and appends record kind ``pod_connector_credential_v1`` to its own
commit log, the same log ``pod_memory_service._resolve_log`` returns, sealed under the
person's own KMS or Key Vault key. The hub never holds the refresh token; access
tokens are never written anywhere (``pod_connector_tokens`` keeps them in memory).

Reading is "the newest record per connector for this owner", exactly as
``pod_ai_selection`` reads its record. ``pod_connector_credential_cleared_v1`` removes
a connector and carries the newest ``issuedAtMs`` forward, so an old envelope replayed
after a disconnect is still a rollback. Each credential has a ``generation``: a
refresh-token rotation or a ``needs_reauth`` mark appends the next generation, and
every write is a compare-and-set against the log head it read.
"""

from __future__ import annotations

import asyncio
import logging
import os
import time
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field, replace
from typing import Any, Callable, Optional, ParamSpec, TypeVar
from uuid import uuid4
from weakref import WeakKeyDictionary

from hushh_mcp.services.pod_connector_credential_seal import (
    CONNECTOR_SCOPES,
    GOOGLE_CONNECTORS,
    GOOGLE_OWNER_CLIENT,
    HOSTED_WEB_CLIENT_PROFILES,
    IDENTITY_SCOPES,
    KIND_AUTHORIZATION_CODE,
    REFRESH_TOKEN_MISSING,
    STALE_CREDENTIAL,
    ConnectorCredentialRefused,
    OpenedConnectorCredential,
    allowed_scopes,
)
from hushh_mcp.services.pod_mail_accounts import (
    connection_slot,
    credential_key,
    find_account,
    public_account_id,
)

logger = logging.getLogger(__name__)

RECORD_KIND = "pod_connector_credential_v1"
CLEARED_KIND = "pod_connector_credential_cleared_v1"
ACCOUNT_RECORD_KIND = "pod_mail_account_credential_v1"
ACCOUNT_CLEARED_KIND = "pod_mail_account_credential_cleared_v1"
CREDENTIAL_RECORD_KINDS = frozenset({RECORD_KIND, ACCOUNT_RECORD_KIND})
CREDENTIAL_CLEARED_KINDS = frozenset({CLEARED_KIND, ACCOUNT_CLEARED_KIND})
RECORD_VERSION = 1
STATUS_CONNECTED = "connected"
STATUS_NEEDS_REAUTH = "needs_reauth"
STATUS_ABSENT = "absent"
HUB_BRIDGED_PROFILE = "hub_bridged"


def _parse_hub_grant_ttl_s(raw: Optional[str], *, default: float = 0.0) -> float:
    if raw is None or not raw.strip():
        return default
    try:
        parsed = float(raw.strip())
    except ValueError:
        return default
    return max(0.0, min(parsed, 300.0))


# Default 0.0 preserves immediate revocation semantics on every read; set
# HUSHH_POD_HUB_GRANT_TTL_S (e.g. 30) to enable bounded short-TTL grant caching.
_HUB_GRANT_TTL_S = _parse_hub_grant_ttl_s(os.getenv("HUSHH_POD_HUB_GRANT_TTL_S"), default=0.0)
_HUB_GRANT_CACHE: dict[str, tuple[Optional["ConnectorCredential"], float]] = {}
_APPEND_ATTEMPTS = 3


class ConnectorCredentialsUnavailable(RuntimeError):
    """This pod could not read its owner's connector logins."""


class ConnectorStoreMissing(RuntimeError):
    """This pod has no durable store, so it holds no connector login."""


@dataclass(frozen=True)
class ConnectorCredential:
    """One connector's login. Secrets never appear in a repr."""

    credential_id: str
    connector_id: str
    provider: str
    account_subject: str
    granted_scopes: tuple[str, ...]
    client_profile: str
    client_id: str
    generation: int
    status: str
    connected_at_ms: int
    issued_at_ms: int
    refresh_token: str = field(default="", repr=False)
    client_secret: Optional[str] = field(default=None, repr=False)
    mcp: Optional[dict[str, Any]] = field(default=None, repr=False)
    account_id: str = ""
    account_email: str = field(default="", repr=False)
    gmail_mailbox_lineage: str = ""
    # Old log entries can represent a combined hosted grant. A new sign-in
    # verified for one service must keep that boundary across token rotations.
    service_bound_refresh: bool = False

    @property
    def gmail_mailbox_id(self) -> str:
        """Stable identity within a Gmail connection, independent of its current OAuth grant."""
        return self.gmail_mailbox_lineage or self.credential_id


def _now_ms() -> int:
    return int(time.time() * 1000)


def _from_payload(payload: Mapping[str, Any]) -> Optional[ConnectorCredential]:
    """A stored record as a credential; a malformed one is ignored, never half-used."""
    try:
        status = str(payload["status"])
        if status not in {STATUS_CONNECTED, STATUS_NEEDS_REAUTH}:
            return None
        return ConnectorCredential(
            credential_id=str(payload["credentialId"]),
            connector_id=str(payload["connectorId"]),
            provider=str(payload["provider"]),
            account_subject=str(payload.get("accountSubject") or ""),
            granted_scopes=tuple(str(s) for s in payload.get("grantedScopes") or ()),
            client_profile=str(payload.get("clientProfile") or ""),
            client_id=str(payload.get("clientId") or ""),
            generation=int(payload["generation"]),
            status=status,
            connected_at_ms=int(payload["connectedAtMs"]),
            issued_at_ms=int(payload["issuedAtMs"]),
            refresh_token=str(payload.get("refreshToken") or ""),
            client_secret=payload.get("clientSecret") or None,
            mcp=dict(payload["mcp"]) if isinstance(payload.get("mcp"), Mapping) else None,
            account_id=str(payload.get("accountId") or ""),
            account_email=str(payload.get("accountEmail") or ""),
            gmail_mailbox_lineage=str(payload.get("gmailMailboxLineage") or ""),
            service_bound_refresh=payload.get("serviceBoundRefresh") is True,
        )
    except (KeyError, TypeError, ValueError):
        logger.warning("pod_connector_credentials.stored_record_ignored")
        return None


def credentials_from_records(
    records: Any, *, hushh_id: str
) -> tuple[dict[str, ConnectorCredential], dict[str, int]]:
    """(newest credential per connector, newest ``issuedAtMs`` per connector)."""
    current: dict[str, ConnectorCredential] = {}
    floors: dict[str, int] = {}
    _apply_credential_records(current, floors, {}, records, hushh_id=hushh_id)
    return current, floors


def _apply_credential_records(
    current: dict[str, ConnectorCredential],
    floors: dict[str, int],
    disconnected: dict[str, int],
    records: Any,
    *,
    hushh_id: str,
) -> None:
    """Fold login, envelope replay floor and last Google disconnect independently."""
    for record in records or []:
        kind = str((record or {}).get("kind") or "")
        if kind not in CREDENTIAL_RECORD_KINDS | CREDENTIAL_CLEARED_KINDS:
            continue
        payload = (record or {}).get("payload") or {}
        if not isinstance(payload, Mapping) or str(payload.get("hushh_id") or "") != hushh_id:
            continue
        connector = str(payload.get("connectorId") or "")
        try:
            key = credential_key(connector, str(payload.get("accountId") or ""))
        except ValueError:
            raise ConnectorCredentialsUnavailable("invalid mailbox record") from None
        issued = payload.get("issuedAtMs")
        if type(issued) is int:
            floors[connector] = max(floors.get(connector, 0), issued)
        if bool(payload.get("accountId")) != (kind in {ACCOUNT_RECORD_KIND, ACCOUNT_CLEARED_KIND}):
            raise ConnectorCredentialsUnavailable("invalid mailbox record version")
        if kind in CREDENTIAL_CLEARED_KINDS and connector in GOOGLE_CONNECTORS:
            cleared = payload.get("clearedAtMs")
            if type(cleared) is int:
                # Keep at most two times per Google service. A secondary clear
                # must not suppress an unrelated default in the Hub inventory.
                slot = connector if kind == CLEARED_KIND else f"{connector}:additional"
                disconnected[slot] = max(disconnected.get(slot, 0), cleared)
        credential = _from_payload(payload) if kind in CREDENTIAL_RECORD_KINDS else None
        if credential is None:
            current.pop(key, None)
        else:
            current[key] = credential


_CredentialState = tuple[dict[str, ConnectorCredential], dict[str, int], dict[str, int]]


async def _folded_credentials(log: Any, *, hushh_id: str) -> tuple[dict, dict, dict, int]:
    """Credentials folded incrementally from the log; same result as a full replay."""
    from hushh_mcp.services.pod_log_fold import fold_kinds

    def _reduce(state: _CredentialState, batch: Any) -> _CredentialState:
        current, floors, disconnected = dict(state[0]), dict(state[1]), dict(state[2])
        _apply_credential_records(current, floors, disconnected, batch, hushh_id=hushh_id)
        return current, floors, disconnected

    (current, floors, disconnected), last_seq = await fold_kinds(
        log,
        kinds=CREDENTIAL_RECORD_KINDS | CREDENTIAL_CLEARED_KINDS,
        key=("connector_credentials", hushh_id),
        initial=({}, {}, {}),
        reducer=_reduce,
    )
    # Callers may edit what they receive; the cached state stays untouched.
    return dict(current), dict(floors), dict(disconnected), last_seq


async def _snapshot(log: Any, *, hushh_id: str) -> tuple[dict, dict, dict, int]:
    from hushh_mcp.services.pod_ai_selection import _same_owner_journal
    from hushh_mcp.services.pod_recovery_projection import replay_owner_records_with_cursor
    from hushh_mcp.services.pod_session_authority import active_session_authority

    authority = active_session_authority()
    authority_log = getattr(getattr(authority, "store", None), "_log", None)
    shared = getattr(authority, "recovery_projection", None) is not None and _same_owner_journal(
        log, authority_log, hushh_id
    )
    recovered = await replay_owner_records_with_cursor(log) if shared else None
    if recovered is None:
        folded = await _folded_credentials(log, hushh_id=hushh_id)
        if shared:
            # The projection budget can force a long history fold after its lease check.
            await authority.require_held()
        return folded
    records, cursor = recovered
    # Unrelated commits advance the CAS head even when no records were retained.
    last_seq = cursor.seq if cursor else 0
    current, floors, disconnected = {}, {}, {}
    _apply_credential_records(current, floors, disconnected, records, hushh_id=hushh_id)
    return current, floors, disconnected, last_seq


async def read_connector_credentials(
    log: Any, *, hushh_id: str
) -> tuple[dict[str, ConnectorCredential], dict[str, int]]:
    if log is None:
        return {}, {}
    current, floors, _, _ = await _snapshot(log, hushh_id=hushh_id)
    return current, floors


def _last_disconnect(disconnected: dict[str, int], connector_id: str) -> int:
    # Before Google answers there is no verified subject for an Add request.
    return max(disconnected.get(connector_id, 0), disconnected.get(f"{connector_id}:additional", 0))


async def read_sign_in_snapshot(
    log: Any, *, hushh_id: str, connector_id: str
) -> tuple[dict[str, ConnectorCredential], dict[str, int], int]:
    """Recover a failed startup projection before exchanging any authorization code."""
    if connector_id in GOOGLE_CONNECTORS and not await ensure_loaded(log):
        raise ConnectorCredentialsUnavailable("connector logins unavailable")
    current, floors, disconnected, _ = await _snapshot(log, hushh_id=hushh_id)
    return current, floors, _last_disconnect(disconnected, connector_id)


Build = Callable[[dict, dict, dict], tuple[Optional[str], Optional[dict], Any]]


async def _append_against_snapshot(log: Any, *, hushh_id: str, build: Build) -> Any:
    """Append only onto the head the login and disconnect checks were computed from."""
    from hushh_mcp.services.pod_commit_log import PodLogConflict  # noqa: PLC0415

    if log is None:
        raise ConnectorStoreMissing("this pod has no durable store for connector logins")
    for _ in range(_APPEND_ATTEMPTS):
        projection_version = _ACTIVE_VERSION
        current, floors, disconnected, last_seq = await _snapshot(log, hushh_id=hushh_id)
        try:
            kind, payload, result = build(current, floors, disconnected)
        except MailAccountAlreadyConnected as exc:
            if projection_version != _ACTIVE_VERSION:
                continue
            existing = find_account(current, exc.account_id, exc.connector_id)
            if existing is not None:
                _refresh_active(
                    connector=credential_key(existing.connector_id, existing.account_id),
                    credential=existing,
                )
            raise
        if kind is None or payload is None:
            return result
        try:
            await log.append(kind, payload, expected_seq=last_seq)
        except PodLogConflict:
            continue
        _refresh_active(
            connector=credential_key(
                str(payload["connectorId"]), str(payload.get("accountId") or "")
            ),
            credential=result,
        )
        return result
    raise PodLogConflict("the connector login could not be recorded against a stable head")


def _payload(hushh_id: str, credential: ConnectorCredential) -> dict[str, Any]:
    return {
        "hushh_id": hushh_id,
        "version": RECORD_VERSION,
        "credentialId": credential.credential_id,
        "connectorId": credential.connector_id,
        "provider": credential.provider,
        "accountSubject": credential.account_subject,
        "grantedScopes": list(credential.granted_scopes),
        "refreshToken": credential.refresh_token,
        "clientProfile": credential.client_profile,
        "clientId": credential.client_id,
        "clientSecret": credential.client_secret,
        "mcp": credential.mcp,
        "accountId": credential.account_id,
        "accountEmail": credential.account_email,
        **({"serviceBoundRefresh": True} if credential.service_bound_refresh else {}),
        **(
            {"gmailMailboxLineage": credential.gmail_mailbox_lineage}
            if credential.gmail_mailbox_lineage
            else {}
        ),
        "generation": credential.generation,
        "status": credential.status,
        "connectedAtMs": credential.connected_at_ms,
        "issuedAtMs": credential.issued_at_ms,
    }


class MailAccountAlreadyConnected(ConnectorCredentialRefused):
    def __init__(self, account_id: str, connector_id: str = "gmail"):
        super().__init__("MAIL_ACCOUNT_ALREADY_CONNECTED")
        self.account_id = account_id
        self.connector_id = connector_id


def verified_google_scopes(
    opened: OpenedConnectorCredential,
    granted: tuple[str, ...],
    previous: Optional[ConnectorCredential],
) -> tuple[str, ...]:
    """Keep proven permissions for this service and preserve every existing capability."""
    prior = previous.granted_scopes if previous is not None else ()
    levels = CONNECTOR_SCOPES[opened.connector_id]
    if not any(set(group).issubset(opened.scopes) for group in levels["read"]):
        raise ConnectorCredentialRefused("SCOPE_NOT_GRANTED")
    selected = (set(opened.scopes) | set(prior) | IDENTITY_SCOPES) & allowed_scopes(
        opened.connector_id
    )
    # Incremental consent can return scopes for other tools or a higher access level.
    kept = tuple(dict.fromkeys(scope for scope in granted if scope in selected))
    for level, alternatives in levels.items():
        # A management grant can satisfy a previous read permission, never the reverse.
        wanted = level == "read" or any(
            set(group).issubset(source)
            for group in alternatives
            for source in (opened.scopes, prior)
        )
        if wanted and not any(set(group).issubset(kept) for group in alternatives):
            raise ConnectorCredentialRefused("SCOPE_NOT_GRANTED")
    return kept


async def google_login_is_current(
    log: Any, *, hushh_id: str, recorded: ConnectorCredential
) -> bool:
    """Verify durable custody without substituting a sibling, cached or bridged grant."""
    key = credential_key(recorded.connector_id, recorded.account_id)
    version = _ACTIVE_VERSION
    held, _ = await read_connector_credentials(log, hushh_id=hushh_id)
    current = held.get(key)
    if _ACTIVE_VERSION == version and current != _ACTIVE.get(key):
        _refresh_active(connector=key, credential=current)
    if _LOAD_FAILED:
        raise ConnectorCredentialsUnavailable("connector logins unavailable")
    if (
        current is None
        or current != _ACTIVE.get(key)
        or effective_credential_status(current) != STATUS_CONNECTED
    ):
        return False
    if current == recorded:
        return True
    # An immediate watch renewal can rotate the same refresh token. No other field
    # (including the owner-selected account, login ID or permissions) may change.
    return current.generation > recorded.generation and current == replace(
        recorded, generation=current.generation, refresh_token=current.refresh_token
    )


async def record_connector_credential(
    log: Any,
    *,
    hushh_id: str,
    opened: OpenedConnectorCredential,
    account_subject: str,
    granted_scopes: tuple[str, ...],
    refresh_token: str,
    now_ms: Optional[int] = None,
    account_email: str = "",
    expected_credentials: Optional[Mapping[str, ConnectorCredential]] = None,
    prepared_at_ms: int | None = None,
) -> ConnectorCredential:
    """Make ``opened`` this connector's login. Refuses one that is not strictly newer."""

    def build(
        current: dict, floors: dict, disconnected: dict
    ) -> tuple[str, dict, ConnectorCredential]:
        if opened.issued_at_ms <= floors.get(opened.connector_id, 0):
            raise ConnectorCredentialRefused(STALE_CREDENTIAL)
        # A callback can be sealed after a disconnect that cancelled the original sign-in.
        if prepared_at_ms is not None and prepared_at_ms <= _last_disconnect(
            disconnected, opened.connector_id
        ):
            raise ConnectorCredentialRefused(STALE_CREDENTIAL)
        try:
            account_id, previous = connection_slot(current, opened, account_subject)
            if opened.connector_id == "calendar" and previous is None:
                from hushh_mcp.services.google_calendar_account_status import MAX_CALENDAR_ACCOUNTS

                if (
                    sum(item.connector_id == "calendar" for item in current.values())
                    >= MAX_CALENDAR_ACCOUNTS
                ):
                    raise ConnectorCredentialRefused("account_cap_exceeded")
        except ValueError as exc:
            if str(exc) == "MAIL_ACCOUNT_ALREADY_CONNECTED":
                existing = next(
                    item
                    for item in current.values()
                    if item.connector_id == opened.connector_id
                    and item.account_subject == account_subject
                )
                raise MailAccountAlreadyConnected(
                    public_account_id(existing), opened.connector_id
                ) from None
            raise ConnectorCredentialRefused(str(exc)) from None
        scopes = granted_scopes
        if opened.kind == KIND_AUTHORIZATION_CODE:
            if not account_subject or (previous and previous.account_subject != account_subject):
                raise ConnectorCredentialRefused("MAIL_ACCOUNT_MISMATCH")
            if not refresh_token:
                raise ConnectorCredentialRefused(REFRESH_TOKEN_MISSING)
            key = credential_key(opened.connector_id, account_id)
            if expected_credentials is not None and (
                expected_credentials.get(key) != previous
                or (
                    opened.client_profile == "owner_client"
                    and expected_credentials.get(GOOGLE_OWNER_CLIENT)
                    != current.get(GOOGLE_OWNER_CLIENT)
                )
            ):
                # A disconnect or rotation during admission or exchange supersedes this attempt.
                raise ConnectorCredentialRefused(STALE_CREDENTIAL)
            scopes = verified_google_scopes(opened, granted_scopes, previous)
        gmail_mailbox_lineage = ""
        if opened.connector_id == "gmail":
            # Only the verified same-subject credential in this slot can carry the lineage.
            if previous and account_subject and previous.account_subject == account_subject:
                gmail_mailbox_lineage = previous.gmail_mailbox_id
            else:
                # A new or explicitly disconnected mailbox has no connection to earlier references.
                gmail_mailbox_lineage = f"mailbox-{uuid4().hex}"
        credential = ConnectorCredential(
            credential_id=opened.credential_id,
            connector_id=opened.connector_id,
            provider=opened.provider,
            account_subject=account_subject,
            granted_scopes=tuple(scopes),
            client_profile=opened.client_profile or "",
            client_id=opened.client_id or "",
            generation=(previous.generation + 1) if previous else 1,
            status=STATUS_CONNECTED,
            connected_at_ms=now_ms if now_ms is not None else _now_ms(),
            issued_at_ms=opened.issued_at_ms,
            refresh_token=refresh_token,
            client_secret=opened.client_secret,
            mcp=opened.mcp,
            account_id=account_id,
            account_email=account_email,
            gmail_mailbox_lineage=gmail_mailbox_lineage,
            service_bound_refresh=(
                opened.client_profile in HOSTED_WEB_CLIENT_PROFILES
                and set(granted_scopes) <= allowed_scopes(opened.connector_id)
            ),
        )
        return (
            ACCOUNT_RECORD_KIND if credential.account_id else RECORD_KIND,
            _payload(hushh_id, credential),
            credential,
        )

    recorded: ConnectorCredential = await _append_against_snapshot(
        log, hushh_id=hushh_id, build=build
    )
    return recorded


async def advance_credential(
    log: Any,
    *,
    hushh_id: str,
    connector_id: str,
    expected_generation: int,
    expected_credential_id: Optional[str] = None,
    refresh_token: Optional[str] = None,
    needs_reauth: bool = False,
    account_id: str = "",
) -> Optional[ConnectorCredential]:
    """Rotate the refresh token or mark ``needs_reauth``, as the next generation.

    Only from ``expected_generation``: when another write already moved the
    credential on, nothing is written and the newer credential is returned.
    """

    def build(
        current: dict, _floors: dict, _disconnected: dict
    ) -> tuple[Optional[str], Optional[dict], Any]:
        held: Optional[ConnectorCredential] = current.get(credential_key(connector_id, account_id))
        if (
            held is None
            or held.generation != expected_generation
            or (expected_credential_id is not None and held.credential_id != expected_credential_id)
        ):
            return None, None, held
        changes: dict[str, Any] = {"generation": held.generation + 1}
        if needs_reauth:
            changes.update(status=STATUS_NEEDS_REAUTH, refresh_token="")
        elif refresh_token:
            changes["refresh_token"] = refresh_token
        nxt = replace(held, **changes)
        return ACCOUNT_RECORD_KIND if nxt.account_id else RECORD_KIND, _payload(hushh_id, nxt), nxt

    advanced: Optional[ConnectorCredential] = await _append_against_snapshot(
        log, hushh_id=hushh_id, build=build
    )
    return advanced


async def clear_connector_credential(
    log: Any,
    *,
    hushh_id: str,
    connector_id: str,
    reason: str = "owner",
    expected_credential_id: Optional[str] = None,
    account_id: str = "",
) -> Optional[ConnectorCredential]:
    """Remove a connector; idempotent. Returns what was held, for revocation."""

    removed: list[ConnectorCredential] = []

    def build(
        current: dict, floors: dict, _disconnected: dict
    ) -> tuple[Optional[str], Optional[dict], Any]:
        removed.clear()
        held = current.get(credential_key(connector_id, account_id))
        if expected_credential_id is not None and (
            held is None or held.credential_id != expected_credential_id
        ):
            return None, None, None
        if held is not None:
            removed.append(held)
        elif connector_id not in GOOGLE_CONNECTORS or account_id:
            return None, None, None
        # The first sign-in may be waiting at Google while the local slot is empty.
        # Record that cancellation without inventing a credential to erase or revoke.
        return (
            ACCOUNT_CLEARED_KIND if account_id else CLEARED_KIND,
            {
                "hushh_id": hushh_id,
                "version": RECORD_VERSION,
                "connectorId": connector_id,
                "accountId": account_id,
                "credentialId": held.credential_id if held else "",
                "generation": held.generation + 1 if held else 0,
                "issuedAtMs": floors.get(connector_id, 0),
                "clearedAtMs": _now_ms(),
                "reason": reason,
            },
            None,
        )

    await _append_against_snapshot(log, hushh_id=hushh_id, build=build)
    return removed[0] if removed else None


# -- process-wide active copy --------------------------------------------------------

_ACTIVE: dict[str, ConnectorCredential] = {}
_ACTIVE_VERSION = 0
_KNOWN_CONNECTORS: set[str] = set()
_LOAD_FAILED = True
_LOAD_LOCKS: WeakKeyDictionary[asyncio.AbstractEventLoop, asyncio.Lock] = WeakKeyDictionary()


def _refresh_active(*, connector: str, credential: Optional[ConnectorCredential]) -> None:
    global _ACTIVE, _ACTIVE_VERSION, _KNOWN_CONNECTORS
    _ACTIVE_VERSION += 1
    _KNOWN_CONNECTORS = _KNOWN_CONNECTORS | {connector}
    # Replace, never edit in place: ``read_login`` may be reading from a worker thread.
    remaining = {name: held for name, held in _ACTIVE.items() if name != connector}
    _ACTIVE = remaining if credential is None else {**_ACTIVE, connector: credential}
    base_connector = connector.split(":", 1)[0]
    clear_hub_bridged_credential_cache(base_connector)


def set_active_connector_credentials(
    credentials: Mapping[str, ConnectorCredential], *, known_connector_ids: Iterable[str] = ()
) -> None:
    global _ACTIVE, _ACTIVE_VERSION, _KNOWN_CONNECTORS, _LOAD_FAILED
    _ACTIVE_VERSION += 1
    _ACTIVE = dict(credentials)
    _KNOWN_CONNECTORS = {*credentials, *known_connector_ids}
    _LOAD_FAILED = False
    clear_hub_bridged_credential_cache()


def _hub_grant_slot(connector_id: str, account_id: str = "") -> str:
    clean_account = "" if not account_id or account_id == "default" else account_id
    return f"{connector_id}:{clean_account}" if clean_account else connector_id


def clear_hub_bridged_credential_cache(
    connector_id: str | None = None, *, account_id: str | None = None
) -> None:
    if connector_id is None:
        _HUB_GRANT_CACHE.clear()
        return
    target = _hub_grant_slot(connector_id, account_id or "")
    for key in [
        k
        for k in _HUB_GRANT_CACHE
        if k == target or (account_id is None and k.startswith(f"{connector_id}:"))
    ]:
        _HUB_GRANT_CACHE.pop(key, None)


invalidate_hub_grant_cache = clear_hub_bridged_credential_cache


def _effective_hub_grant_ttl_s() -> float:
    raw = os.getenv("HUSHH_POD_HUB_GRANT_TTL_S")
    if raw is not None and raw.strip():
        return _parse_hub_grant_ttl_s(raw, default=_HUB_GRANT_TTL_S)
    return max(0.0, float(_HUB_GRANT_TTL_S))


def _hub_bridge_active() -> bool:
    """Whether a login this agent does not hold is looked up at the hub."""
    from hushh_mcp.services.pod_hub_client import hub_base_url  # noqa: PLC0415
    from hushh_mcp.services.pod_owner_cloud import (  # noqa: PLC0415
        hosted_ace_runtime,
        owner_cloud_agent,
    )

    return bool(hosted_ace_runtime() and not owner_cloud_agent() and hub_base_url())


_P = ParamSpec("_P")
_T = TypeVar("_T")


async def read_login(read: Callable[_P, _T], *args: _P.args, **kwargs: _P.kwargs) -> _T:
    """Run a login read without holding the agent's loop.

    A hub-bridged login is looked up on every read so a revocation applies at once,
    and that lookup is a blocking request of up to ten seconds. Async callers must
    come through here: one slow lookup on the loop stalls every stream and the lease.
    """
    if not _hub_bridge_active():
        return read(*args, **kwargs)
    return await asyncio.to_thread(read, *args, **kwargs)


def _hub_bridged_credential(
    connector_id: str, *, account_id: str = ""
) -> Optional[ConnectorCredential]:
    if connector_id not in {"calendar", "gmail", "drive"} or not _hub_bridge_active():
        return None
    from hushh_mcp.services.pod_hub_client import (  # noqa: PLC0415
        PodHubUnavailable,
        get_pod_hub_client,
    )

    slot = _hub_grant_slot(connector_id, account_id)
    # A default login or its durable disconnect owns that slot. Never revive
    # an older Hub login through a lookup, cached grant or late broker reply.
    if slot == connector_id and connector_id in _KNOWN_CONNECTORS:
        return None
    now = time.monotonic()
    ttl_s = _effective_hub_grant_ttl_s()
    if ttl_s > 0.0:
        cached = _HUB_GRANT_CACHE.get(slot)
        if cached is not None and cached[1] > now:
            return cached[0]
    try:
        body = get_pod_hub_client().broker_google_connector_token(
            service=connector_id,
            action="grant",
            account_id=account_id or "default",
        )
    except PodHubUnavailable:
        raise ConnectorCredentialsUnavailable("Google connection lookup unavailable") from None
    if slot == connector_id and connector_id in _KNOWN_CONNECTORS:
        return None
    status = str(body.get("status") or STATUS_ABSENT)
    if status not in {STATUS_CONNECTED, STATUS_NEEDS_REAUTH}:
        if ttl_s > 0.0:
            _HUB_GRANT_CACHE[slot] = (None, now + min(5.0, ttl_s))
        else:
            _HUB_GRANT_CACHE.pop(slot, None)
        return None
    bridged = ConnectorCredential(
        credential_id=str(body.get("credentialId") or f"hub-{connector_id}"),
        connector_id=connector_id,
        provider="google",
        account_subject=str(body.get("accountSubject") or ""),
        granted_scopes=tuple(str(s) for s in (body.get("grantedScopes") or ())),
        client_profile=HUB_BRIDGED_PROFILE,
        client_id="",
        generation=max(1, int(body.get("generation") or 1)),
        status=status,
        connected_at_ms=int(body.get("connectedAtMs") or 1),
        issued_at_ms=_now_ms(),
        refresh_token="",
        account_id=account_id or "",
        account_email=str(body.get("accountEmail") or ""),
    )
    if ttl_s > 0.0:
        _HUB_GRANT_CACHE[slot] = (bridged, now + ttl_s)
    else:
        _HUB_GRANT_CACHE.pop(slot, None)
    return bridged


def active_connector_credential(
    connector_id: str, *, account_id: str = ""
) -> Optional[ConnectorCredential]:
    """The login a connector uses now, or None. Raises when the logins could not be read."""
    if _LOAD_FAILED:
        raise ConnectorCredentialsUnavailable("this pod could not read its connector logins")
    active = _ACTIVE
    normalized_account = "" if account_id == "default" else account_id
    local = active.get(credential_key(connector_id, normalized_account))
    if normalized_account:
        if local is None:
            local = find_account(active, normalized_account, connector_id)
        if local is not None:
            return local
        return _hub_bridged_credential(connector_id, account_id=normalized_account)
    if local is not None and effective_credential_status(local) == STATUS_CONNECTED:
        return local
    extras = [
        item
        for key, item in active.items()
        if item.connector_id == connector_id and key != connector_id
    ]
    if connector_id == "calendar" and extras:
        return local
    connected_extra = next(
        (item for item in extras if effective_credential_status(item) == STATUS_CONNECTED),
        None,
    )
    if connected_extra is not None:
        return connected_extra
    if local is not None:
        return local
    if extras:
        return extras[0]
    return _hub_bridged_credential(connector_id, account_id="")


def connector_account_credentials(
    connector_id: str, *, include_hub_bridge: bool = False
) -> tuple[ConnectorCredential, ...]:
    if _LOAD_FAILED:
        raise ConnectorCredentialsUnavailable("this pod could not read its connector logins")
    active = _ACTIVE
    primary = active.get(connector_id)
    extras = [
        item
        for key, item in active.items()
        if item.connector_id == connector_id and key != connector_id
    ]
    ordered = ([primary] if primary is not None else []) + extras
    if not ordered and include_hub_bridge:
        bridged = _hub_bridged_credential(connector_id)
        if bridged is not None:
            return (bridged,)
    return tuple(ordered)


def active_connector_account(
    connector_id: str, account_id: str, *, include_hub_bridge: bool = False
) -> Optional[ConnectorCredential]:
    if _LOAD_FAILED:
        raise ConnectorCredentialsUnavailable("this pod could not read its connector logins")
    found = find_account(_ACTIVE, account_id, connector_id)
    if found is not None:
        return found
    if account_id in {"", "default"}:
        local = _ACTIVE.get(connector_id)
        if local is not None:
            return local
        return _hub_bridged_credential(connector_id) if include_hub_bridge else None
    return (
        _hub_bridged_credential(connector_id, account_id=account_id) if include_hub_bridge else None
    )


def mail_account_credentials() -> tuple[ConnectorCredential, ...]:
    return connector_account_credentials("gmail")


def active_mail_account(account_id: str) -> Optional[ConnectorCredential]:
    if _LOAD_FAILED:
        raise ConnectorCredentialsUnavailable("this pod could not read its connector logins")
    return find_account(_ACTIVE, account_id, "gmail")


def held_connector_ids() -> tuple[str, ...]:
    """Every connector this agent holds a login for, from the in-memory copy."""
    if _LOAD_FAILED:
        raise ConnectorCredentialsUnavailable("this pod could not read its connector logins")
    return tuple(_ACTIVE)


def known_connector_ids() -> tuple[str, ...]:
    """IDs reserved by this owner's log, including disconnected credentials."""
    if _LOAD_FAILED:
        raise ConnectorCredentialsUnavailable("this pod could not read its connector logins")
    return tuple(_KNOWN_CONNECTORS)


def _validate_google_client_configuration(credential: ConnectorCredential) -> bool:
    from hushh_mcp.services import pod_google_oauth as google  # noqa: PLC0415

    return google.client_matches_active_configuration(
        credential.client_profile, credential.client_id
    )


_PROVIDER_CLIENT_VALIDATORS: dict[str, Callable[[ConnectorCredential], bool]] = {
    "google": _validate_google_client_configuration,
}


def register_provider_client_validator(
    provider: str, validator: Callable[[ConnectorCredential], bool]
) -> None:
    """Register an active OAuth client-configuration validator for a connector provider."""
    normalized = str(provider or "").strip().lower()
    if not normalized:
        raise ValueError("provider name is required")
    _PROVIDER_CLIENT_VALIDATORS[normalized] = validator


def effective_credential_status(credential: Optional[ConnectorCredential]) -> str:
    """Project live usability across any provider without mutating sealed records when env is unset."""
    if credential is None:
        return STATUS_ABSENT
    status = getattr(credential, "status", STATUS_ABSENT)
    if status != STATUS_CONNECTED:
        return status
    profile = getattr(credential, "client_profile", None)
    if profile is None or profile == HUB_BRIDGED_PROFILE:
        return STATUS_CONNECTED
    if not getattr(credential, "refresh_token", None):
        return STATUS_NEEDS_REAUTH
    client_id = getattr(credential, "client_id", "")
    provider = str(getattr(credential, "provider", "") or "google").strip().lower()
    if profile == "owner_client":
        owner = _ACTIVE.get(f"{provider}_owner_client")
        if owner is None or owner.client_id != client_id or not owner.client_secret:
            return STATUS_NEEDS_REAUTH
        return STATUS_CONNECTED
    validator = _PROVIDER_CLIENT_VALIDATORS.get(provider)
    if validator is not None and not validator(credential):
        return STATUS_NEEDS_REAUTH
    return STATUS_CONNECTED


def connector_states() -> Optional[dict[str, str]]:
    """``connected|needs_reauth|absent`` per Google connector; None while unreadable."""
    if _LOAD_FAILED:
        return None
    result: dict[str, str] = {}
    for name in GOOGLE_CONNECTORS:
        accounts = connector_account_credentials(name)
        statuses = [effective_credential_status(item) for item in accounts]
        if any(status == STATUS_CONNECTED for status in statuses):
            result[name] = STATUS_CONNECTED
        elif any(status == STATUS_NEEDS_REAUTH for status in statuses):
            result[name] = STATUS_NEEDS_REAUTH
        else:
            result[name] = STATUS_ABSENT
    return result


def connector_permissions(
    credential: Optional[ConnectorCredential], *, connector_id: str | None = None
) -> dict[str, Any]:
    """Owner-visible capabilities from the actual live grant, without exposing scopes."""
    from hushh_mcp.services.pod_connector_tokens import (  # noqa: PLC0415
        ConnectorTokenError,
        required_scopes,
    )

    capabilities = {"read": False, "manage": False}
    if (
        credential is not None
        and effective_credential_status(credential) == STATUS_CONNECTED
        and (credential.refresh_token or credential.client_profile == HUB_BRIDGED_PROFILE)
    ):
        for level in capabilities:
            try:
                required_scopes(credential.connector_id, level, credential.granted_scopes)
            except ConnectorTokenError:
                continue
            capabilities[level] = True
    access_level = "manage" if capabilities["manage"] else "read" if capabilities["read"] else None
    optional = {
        "contacts": ("readOther", "read_other"),
        "calendar": ("calendarList", "read_calendar_list"),
    }
    if connector_id in optional:
        capability, level = optional[connector_id]
        capabilities[capability] = False
        if credential is not None and capabilities["read"]:
            try:
                required_scopes(connector_id, level, credential.granted_scopes)
            except ConnectorTokenError:
                pass
            else:
                capabilities[capability] = True
    return {"accessLevel": access_level, "capabilities": capabilities}


async def load_connector_credentials(log: Any = None, *, records: Any = None) -> None:
    """Startup (and self-heal): load this owner's logins from the pod's own log. Never raises."""
    global _LOAD_FAILED
    hushh_id = (os.environ.get("HUSSH_ID") or "").strip()
    version = _ACTIVE_VERSION
    try:
        if log is None:
            from hushh_mcp.services.pod_memory_service import _resolve_log  # noqa: PLC0415

            log = _resolve_log()
        if log is None or not hushh_id:
            raise ConnectorStoreMissing("connector custody is not initialized")
        if records is None:
            current, floors, disconnected, _ = await _snapshot(log, hushh_id=hushh_id)
        else:
            current, floors, disconnected = {}, {}, {}
            _apply_credential_records(current, floors, disconnected, records, hushh_id=hushh_id)
    except Exception as exc:  # noqa: BLE001 - startup must never fail on this read
        logger.warning("pod_connector_credentials.load_failed reason=%s", type(exc).__name__)
        if version == _ACTIVE_VERSION:
            _LOAD_FAILED = True
        return
    if version != _ACTIVE_VERSION:
        return  # A newer login or disconnect was published during the read.
    known = {name for name in floors if name not in GOOGLE_CONNECTORS or name in disconnected}
    set_active_connector_credentials(current, known_connector_ids=known)
    logger.info("pod_connector_credentials.loaded count=%d", len(current))


async def ensure_loaded(log: Any = None, *, force: bool = False) -> bool:
    """Self-heal cold or failed connector credential loads from the pod commit log.

    Returns True when the in-memory projection is readable and False when the
    pod still cannot read its connector store.
    """
    if not force and not _LOAD_FAILED:
        return True
    loop = asyncio.get_running_loop()
    lock = _LOAD_LOCKS.get(loop)
    if lock is None:
        lock = asyncio.Lock()
        _LOAD_LOCKS[loop] = lock
    async with lock:
        if not force and not _LOAD_FAILED:
            return True
        await load_connector_credentials(log)
        return not _LOAD_FAILED


__all__ = [
    "CLEARED_KIND",
    "RECORD_KIND",
    "STATUS_ABSENT",
    "STATUS_CONNECTED",
    "STATUS_NEEDS_REAUTH",
    "ConnectorCredential",
    "ConnectorCredentialsUnavailable",
    "ConnectorStoreMissing",
    "active_connector_account",
    "active_connector_credential",
    "advance_credential",
    "clear_connector_credential",
    "clear_hub_bridged_credential_cache",
    "connector_account_credentials",
    "connector_states",
    "connector_permissions",
    "credentials_from_records",
    "ensure_loaded",
    "google_login_is_current",
    "held_connector_ids",
    "invalidate_hub_grant_cache",
    "known_connector_ids",
    "load_connector_credentials",
    "read_connector_credentials",
    "read_sign_in_snapshot",
    "record_connector_credential",
    "register_provider_client_validator",
    "set_active_connector_credentials",
    "verified_google_scopes",
]
