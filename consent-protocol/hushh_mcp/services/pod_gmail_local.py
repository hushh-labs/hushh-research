"""Gmail read inside the owner's own agent, with the login sealed to that agent.

``GmailMetadataReader`` and ``read_email_metadata`` were written against the hub's
``GmailReceiptsService``: a stored connection row, a token the hub refreshes, and an
observation fence over that row. :class:`PodGmailConnection` is a stand-in for exactly
those three seams (``_fetch_connection_row``, ``_ensure_access_token``,
``_refresh_observation``) backed by the agent's own login (``pod_connector_tokens``),
so the reader and the projection run unchanged and no hub table is ever touched. Any
inherited method that would read a hub table refuses with ``HubTableRefused`` instead
of quietly degrading.

:class:`PodLocalEmailReadPort` is the email specialist's port for an owner-cloud
agent: the same ``EmailReadOptions`` bounds, the same signed ``MailObservation``
round trip (bound here to this agent's login instead of a hub service), and the same
fail-closed ``expect_account`` refusal as the hub-door port it replaces. It is built
with no scope token, so a hub door read from it is impossible rather than avoided.
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
import os
import secrets
from dataclasses import replace
from typing import Any, Optional

from hushh_mcp.services import pod_connector_credentials as store
from hushh_mcp.services.gmail_metadata_reader import (
    MAIL_READ_ERROR_CODES,
    GmailMetadataError,
    GmailMetadataReader,
)
from hushh_mcp.services.gmail_receipts_service import (
    _GMAIL_MODIFY_SCOPE,
    _GMAIL_PROFILE_URL,
    GmailApiError,
    GmailReceiptsService,
    _clean_text,
)
from hushh_mcp.services.pod_all_mail_reader import (
    MAIN,
    AllMailReader,
    Mailbox,
    MailboxLogin,
    require_mailbox_login,
)
from hushh_mcp.services.pod_connector_tokens import (
    NEEDS_REAUTH,
    NOT_CONNECTED,
    SCOPE_NOT_GRANTED,
    ConnectorTokenError,
    brokered_access_token,
    google_token_source,
    required_scopes,
)
from hushh_mcp.services.pod_specialist_runtime import (
    PodEmailReadPort,
    PodSpecialistInformationUnavailable,
    current_dependency_trace,
)

GMAIL = "gmail"
_READONLY = "https://www.googleapis.com/auth/gmail.readonly"
_COMPOSE = "https://www.googleapis.com/auth/gmail.compose"
_SEND = "https://www.googleapis.com/auth/gmail.send"
#: Token refusals as the reader's own words. Anything else is a retry, never a guess.
_TOKEN_CODES = {
    NOT_CONNECTED: "connect_required",
    NEEDS_REAUTH: "reconnect_required",
    SCOPE_NOT_GRANTED: "reconnect_required",
}
logger = logging.getLogger(__name__)
_DOORBELL_PRE_TIMEOUT_S = 2.0
_DOORBELL_POST_TIMEOUT_S = 2.0
_PROFILE_TIMEOUT_S = 5.0
_BROKER_TIMEOUT_S = 8.0
_EXTRA_ACCOUNT_TIMEOUT_S = 15.0
_EXTRA_ACCOUNT_CONCURRENCY = 4


class PodLocalMetadataReader(GmailMetadataReader):
    """An authorized read can settle matching notification IDs, never mark mail read."""

    def calendar_source_credential_id(self) -> str | None:
        if self._observation is None:
            return None
        identifier = self._observation.get("observed_credential_id")
        return identifier if isinstance(identifier, str) else None

    async def read(self, operation: Any, arguments: dict[str, Any]) -> dict[str, Any]:
        from hushh_mcp.services.pod_gmail_doorbell import pod_gmail_doorbell

        await store.ensure_loaded()
        bell = pod_gmail_doorbell()
        delivery = None
        account_id = ""
        if operation != "list_needs_reply":
            try:
                async with asyncio.timeout(_DOORBELL_PRE_TIMEOUT_S):
                    await self._require_access()
                    held = await store.read_login(self._gmail._credential)
                    if held is not None:
                        account_id = held.account_id
                        delivery = await bell.queued_work(account_id=account_id)
                        if delivery and delivery["credentialId"] != held.credential_id:
                            delivery = None
                    if delivery:
                        await bell.reconcile_missing(
                            delivery, self._require_access, account_id=account_id
                        )
            except (
                Exception
            ):  # An unavailable receipt cannot authorize or suppress the normal read.
                delivery = None
        result = await super().read(operation, arguments)
        await self.require_current()
        if delivery and self.offered_message_ids():
            try:
                async with asyncio.timeout(_DOORBELL_POST_TIMEOUT_S):
                    await bell.acknowledge_read(
                        delivery, self.offered_message_ids(), account_id=account_id
                    )
            except Exception as exc:
                # Keep the work pending; do not claim a durable receipt for a failed save.
                logger.info("pod_gmail_read.receipt_pending reason=%s", type(exc).__name__)
        await self.require_current()
        return result


class HubTableRefused(RuntimeError):
    """An inherited hub path asked for a database table this agent does not have."""


def _hosted_ace_brokered_gmail() -> bool:
    from hushh_mcp.services.pod_hub_client import hub_base_url  # noqa: PLC0415
    from hushh_mcp.services.pod_owner_cloud import (  # noqa: PLC0415
        hosted_ace_runtime,
        owner_cloud_agent,
    )

    return bool(hosted_ace_runtime() and not owner_cloud_agent() and hub_base_url())


def _brokered_gmail_accounts(include_lost: bool = False) -> list[dict[str, Any]]:
    if not _hosted_ace_brokered_gmail():
        return []
    from hushh_mcp.services.pod_hub_client import PodHubClient, PodHubUnavailable  # noqa: PLC0415

    try:
        body = PodHubClient().broker_google_connector_token(service=GMAIL, action="accounts")
    except PodHubUnavailable:
        return []
    return [
        a
        for a in (body.get("accounts") or [])
        if isinstance(a, dict)
        and (a.get("connected") or (include_lost and a.get("status") == store.STATUS_NEEDS_REAUTH))
    ]


def _held(account_id: str = "") -> Optional[store.ConnectorCredential]:
    if account_id and account_id != "default" and _hosted_ace_brokered_gmail():
        from hushh_mcp.services.pod_hub_client import (  # noqa: PLC0415
            PodHubClient,
            PodHubUnavailable,
        )

        try:
            body = PodHubClient().broker_google_connector_token(
                service=GMAIL, action="grant", account_id=account_id
            )
        except PodHubUnavailable:
            raise GmailMetadataError("retryable") from None
        status = str(body.get("status") or store.STATUS_ABSENT)
        if status not in {store.STATUS_CONNECTED, store.STATUS_NEEDS_REAUTH}:
            return None
        return store.ConnectorCredential(
            credential_id=str(body.get("credentialId") or f"hub-gmail:{account_id}"),
            connector_id=GMAIL,
            provider="google",
            account_subject=str(body.get("accountSubject") or ""),
            granted_scopes=tuple(str(s) for s in (body.get("grantedScopes") or ())),
            client_profile=store.HUB_BRIDGED_PROFILE,
            client_id="",
            generation=max(1, int(body.get("generation") or 1)),
            status=status,
            connected_at_ms=int(body.get("connectedAtMs") or 1),
            issued_at_ms=0,
            refresh_token="",
            account_id=account_id,
            account_email=str(body.get("accountEmail") or ""),
        )
    try:
        target_id = "" if account_id == "default" else account_id
        cred = store.active_connector_credential(GMAIL, account_id=target_id)
        if target_id == "" and (cred is None or cred.status != store.STATUS_CONNECTED):
            all_accounts = store.mail_account_credentials()
            connected_fallback = next(
                (item for item in all_accounts if item.status == store.STATUS_CONNECTED),
                None,
            )
            if connected_fallback is not None:
                return connected_fallback
            if cred is None and all_accounts:
                return all_accounts[0]
        return cred
    except store.ConnectorCredentialsUnavailable:
        raise GmailMetadataError("retryable") from None


def _write_token_refusal(exc: GmailMetadataError, *, code: str, message: str) -> GmailApiError:
    """Why no write token was issued. A slow or unreachable Google is not a missing permission."""
    if exc.code == "retryable":
        return GmailApiError(
            "Gmail is temporarily unavailable. Nothing was changed. Please try again.",
            status_code=503,
            code="GMAIL_PROVIDER_UNAVAILABLE",
        )
    if exc.code == "reconnect_required":
        message = "Reconnect Gmail to continue."
    return GmailApiError(message, status_code=409, code=code)


def _satisfies(credential: store.ConnectorCredential, level: str) -> bool:
    try:
        required_scopes(GMAIL, level, credential.granted_scopes)
    except ConnectorTokenError:
        return False
    return True


class PodGmailConnection(GmailReceiptsService):
    """The hub Gmail service's three credential seams, answered from the agent's login."""

    def __init__(
        self,
        owner_user_id: str,
        *,
        token_source: Any = None,
        account_id: str = "",
        local_grant: store.ConnectorCredential | None = None,
        cached_only: bool = False,
    ) -> None:
        super().__init__()
        if cached_only and local_grant is None:
            raise GmailMetadataError("connection_changed")
        self._cached_only = cached_only
        self._owner = owner_user_id
        self._account_id = local_grant.account_id if local_grant else account_id
        self._local_selection = (
            (store.public_account_id(local_grant), local_grant.credential_id)
            if local_grant
            else None
        )
        self._source = token_source
        self._email = ""
        self._inventory: Mailbox | None = None

    def for_mailbox(self, box: Mailbox) -> PodGmailConnection:
        """Per-read connection. Do not share the main slot's cached profile or change its binding."""
        connection = PodGmailConnection(
            self._owner, token_source=self._source, account_id=self._account_id
        )
        connection._local_selection = self._local_selection
        connection._cached_only = self._cached_only
        connection._inventory = replace(box, gmail=None)
        return connection

    def _credential(self) -> Optional[store.ConnectorCredential]:
        held = self._current_login()
        if self._inventory is not None:
            require_mailbox_login(self._inventory, held)
            # A secondary broker listing supplies an address only. Bind the
            # exact grant at its first lookup, before requesting any token.
            login = self._inventory.login
            if held and login and login.credential_id is None:
                self._inventory = replace(self._inventory, login=MailboxLogin.capture(held))
        return held

    def _current_login(self) -> Optional[store.ConnectorCredential]:
        if self._local_selection is None:
            return _held(self._account_id)
        # The Mail picker verified a pod-held grant. Re-read that same grant
        # across provider awaits, including when a hosted hub broker also exists.
        account, expected = self._local_selection
        try:
            credential = store.active_mail_account(account)
        except store.ConnectorCredentialsUnavailable:
            raise GmailMetadataError("retryable") from None
        if credential is None or credential.credential_id != expected:
            raise GmailMetadataError("connection_changed")
        return credential

    @property
    def db(self) -> Any:
        raise HubTableRefused("kai_gmail_connections is a hub table; this agent holds its own")

    def _tokens(self) -> Any:
        return self._source if self._source is not None else google_token_source()

    def is_configured(self) -> bool:
        return True

    def _fetch_connection_row(self, *, user_id: str) -> dict[str, Any] | None:
        if user_id != self._owner:
            return None
        credential = self._credential()
        if credential is None:
            return None
        scopes = list(credential.granted_scopes)
        if _satisfies(credential, "read") and _READONLY not in scopes:
            # gmail.modify is a superset of readonly; the reader names the read grant.
            scopes.append(_READONLY)
        if _GMAIL_MODIFY_SCOPE in scopes:
            # Google's gmail.modify scope authorizes drafts and sending as well.
            for implied in (_COMPOSE, _SEND):
                if implied not in scopes:
                    scopes.append(implied)
        return {
            "status": "connected"
            if credential.status == store.STATUS_CONNECTED
            else store.STATUS_NEEDS_REAUTH,
            "revoked": False,
            "google_sub": credential.account_subject,
            "google_email": self._email or credential.account_email,
            "scope_csv": " ".join(scopes),
            "credential_id": credential.credential_id,
            "generation": credential.generation,
            "send_enabled": _SEND in scopes,
            "send_grant_generation": credential.generation,
        }

    @staticmethod
    def _refresh_observation(row: dict[str, Any]) -> dict[str, Any]:
        # A reconnect is a new credential id; a rotation or reauth mark a new generation.
        return {
            "observed_credential_id": row.get("credential_id"),
            "observed_generation": f"g{row.get('generation')}",
        }

    async def _token(self, user_id: str, level: str) -> str:
        if user_id != self._owner:
            raise GmailMetadataError("permission_denied")
        if not self._cached_only:
            await store.ensure_loaded()
        if self._local_selection is not None:
            grant = await store.read_login(self._credential)
            if self._cached_only:
                if grant is None:
                    raise GmailMetadataError("connection_changed")
                try:
                    return self._tokens().cached_read(grant, level)
                except ConnectorTokenError as exc:
                    raise GmailMetadataError(_TOKEN_CODES.get(exc.code, "retryable")) from None
        elif self._account_id and self._account_id != "default" and _hosted_ace_brokered_gmail():
            try:
                async with asyncio.timeout(_BROKER_TIMEOUT_S):
                    held = await asyncio.to_thread(self._credential)
                    if held is None:
                        raise GmailMetadataError("connect_required")
                    if held.status == store.STATUS_NEEDS_REAUTH:
                        raise GmailMetadataError("reconnect_required")
                    token, _ = await brokered_access_token(held, level)
                    return token
            except TimeoutError:
                raise GmailMetadataError("retryable") from None
            except ConnectorTokenError as exc:
                raise GmailMetadataError(_TOKEN_CODES.get(exc.code, "retryable")) from None
        try:
            effective_account_id = (
                self._account_id if self._account_id and self._account_id != "default" else ""
            )
            if not effective_account_id:
                held_cred = await store.read_login(self._credential)
                if held_cred is not None and held_cred.account_id:
                    effective_account_id = held_cred.account_id
            if effective_account_id:
                return str(
                    await self._tokens().access_token(GMAIL, level, account_id=effective_account_id)
                )
            return str(await self._tokens().access_token(GMAIL, level))
        except ConnectorTokenError as exc:
            raise GmailMetadataError(_TOKEN_CODES.get(exc.code, "retryable")) from None

    async def _ensure_access_token(
        self, *, user_id: str, level: str = "read"
    ) -> tuple[str, dict[str, Any]]:
        token = await self._token(user_id, level)
        if not self._email:
            # Google supplied this address with the selected account's OAuth grant.
            # Older grants without an address still resolve it from Gmail.
            held = await store.read_login(self._credential)
            self._email = held.account_email if held else ""
        if not self._email:
            try:
                async with asyncio.timeout(_PROFILE_TIMEOUT_S):
                    profile = await self._http_get_json(_GMAIL_PROFILE_URL, token=token)
            except TimeoutError:
                raise GmailMetadataError("retryable") from None
            email = _clean_text(profile.get("emailAddress")).lower()
            if (
                self._inventory
                and self._inventory.email
                and email.casefold() != self._inventory.email.casefold()
            ):
                raise GmailMetadataError("connection_changed")
            self._email = email
        row = await store.read_login(self._fetch_connection_row, user_id=user_id)
        if row is None:
            raise GmailMetadataError("connect_required")
        return token, row

    async def get_send_access_token(
        self, *, user_id: str, expected_sender: dict[str, Any] | None = None
    ) -> str:
        """Mint a send-capable (``manage``) Gmail token even when ``gmail.readonly`` is also held."""
        await self.assert_send_ready(user_id=user_id)
        try:
            access_token, row = await self._ensure_access_token(user_id=user_id, level="manage")
        except GmailMetadataError as exc:
            raise _write_token_refusal(
                exc,
                code="GMAIL_SEND_PERMISSION_REQUIRED",
                message="Allow Gmail sending before sending mail.",
            ) from None
        self._assert_send_row_ready(row)
        if expected_sender is not None:
            actual = self._send_grant_identity(row)
            current = await self.send_grant_identity(user_id=user_id)
            if actual != expected_sender or current != expected_sender:
                raise GmailApiError(
                    "The sending account or permission changed. Review the email again.",
                    status_code=409,
                    code="GMAIL_SENDER_CHANGED",
                )
        return access_token

    async def get_compose_access_token(
        self, *, user_id: str, expected_sender: dict[str, Any] | None = None
    ) -> str:
        """Mint a compose-capable (``manage``) Gmail token even when ``gmail.readonly`` is also held."""
        row = await store.read_login(self._fetch_connection_row, user_id=user_id)
        if not row or self._derive_connection_state(row) != "connected":
            raise GmailApiError("Connect Gmail first", status_code=409, code="GMAIL_NOT_CONNECTED")
        if _COMPOSE not in self._granted_scopes(row):
            raise GmailApiError(
                "Enable Gmail drafts before saving a draft.",
                status_code=409,
                code="GMAIL_COMPOSE_PERMISSION_REQUIRED",
            )
        try:
            access_token, current = await self._ensure_access_token(user_id=user_id, level="manage")
        except GmailMetadataError as exc:
            raise _write_token_refusal(
                exc,
                code="GMAIL_COMPOSE_PERMISSION_REQUIRED",
                message="Enable Gmail drafts before saving a draft.",
            ) from None
        if _COMPOSE not in self._granted_scopes(current):
            raise GmailApiError(
                "Enable Gmail drafts before saving a draft.",
                status_code=409,
                code="GMAIL_COMPOSE_PERMISSION_REQUIRED",
            )
        if expected_sender is not None:
            actual = self._compose_grant_identity(current)
            latest = await self.compose_grant_identity(user_id=user_id)
            if actual != expected_sender or latest != expected_sender:
                raise GmailApiError(
                    "The Gmail account or draft permission changed. Review the draft again.",
                    status_code=409,
                    code="GMAIL_SENDER_CHANGED",
                )
        return access_token

    def _mark_connection_needs_reauth(
        self, *, user_id: str, message: str, observed: dict[str, Any]
    ) -> None:
        if self._cached_only:
            return
        # Google refused a fresh token: drop it so the next read refreshes, and a dead
        # login then surfaces as needs_reauth from the token source itself.
        self._tokens().forget(
            GMAIL, account_id=self._account_id
        ) if self._account_id else self._tokens().forget(GMAIL)

    def _derive_connection_state(self, row: dict[str, Any] | None) -> str:
        if not row:
            return "not_connected"
        return "connected" if row.get("status") == "connected" else "needs_reauth"

    async def get_status(self, *, user_id: str) -> dict[str, Any]:
        await store.ensure_loaded()
        row = await store.read_login(self._fetch_connection_row, user_id=user_id)
        payload = await store.read_login(
            self._serialize_status_payload, user_id=user_id, row=row, latest_run=None
        )
        payload["receipt_history_available"] = False
        payload["receipt_sync_available"] = False
        payload["private_agent_required"] = True
        return payload

    def modify_permission_granted(self, row: dict[str, Any] | None) -> bool:
        credential = self._credential()
        return (
            self._derive_connection_state(row) == "connected"
            and credential is not None
            and _satisfies(credential, "manage")
            and _GMAIL_MODIFY_SCOPE in credential.granted_scopes
        )

    async def get_modify_access_token(self, *, user_id: str, expected_google_sub: str) -> str:
        row = await store.read_login(self._fetch_connection_row, user_id=user_id)
        if not row or self._derive_connection_state(row) != "connected":
            raise GmailApiError("Connect Gmail first", status_code=409, code="GMAIL_NOT_CONNECTED")
        if not expected_google_sub or row.get("google_sub") != expected_google_sub:
            raise GmailApiError(
                "Your Gmail connection changed. Review this change again.",
                status_code=409,
                code="GMAIL_MAILBOX_CONNECTION_CHANGED",
            )
        try:
            return await self._token(user_id, "manage")
        except GmailMetadataError as exc:
            raise _write_token_refusal(
                exc,
                code="GMAIL_MODIFY_PERMISSION_REQUIRED",
                message="Allow Gmail changes before organizing mail.",
            ) from None


def owner_session_turn(turn_token: str, verifier: Any) -> bool:
    """True only for a turn the pod's own session authority admitted for the owner.

    That turn carries a ``pod-session:`` token and the local verifier that re-checks it
    on every read. A hub-verified consent token is never enough to reach the agent's
    own Gmail login: the hub would then be able to ask for the owner's mail.
    """
    from hushh_mcp.services.pod_session_authority import LOCAL_TOKEN_PREFIX

    return verifier is not None and str(turn_token or "").startswith(LOCAL_TOKEN_PREFIX)


class PodLocalEmailReadPort(PodEmailReadPort):
    """The email specialist's port when the agent holds its own Gmail login.

    It serves only a turn the owner's own session admitted (``owner_session``); any
    other turn is refused before a token is asked for, never sent to the hub door.
    """

    def __init__(
        self,
        owner_user_id: str,
        connection: Optional[PodGmailConnection] = None,
        *,
        owner_session: bool = False,
    ):
        super().__init__(owner_user_id, "")
        self._connection = connection or PodGmailConnection(owner_user_id)
        self._scope_digest = hashlib.sha256(secrets.token_bytes(32)).hexdigest()
        self._owner_session = owner_session

    def require_owner_session(self) -> None:
        if not self._owner_session:
            raise PermissionError("Email on this agent answers only the owner's own session")

    async def preflight_mail_read_status(self, *, user_id: str) -> str | None:
        """Check owner-local Gmail readiness before spending a planner LLM turn."""
        self.require_owner_session()
        if user_id != self._owner:
            raise PermissionError("Email owner mismatch")
        await store.ensure_loaded()
        try:
            status = await self._connection.preflight_mail_read_status(user_id=user_id)
            if status == "connect_required" and not self._connection._account_id:
                brokered = await store.read_login(_brokered_gmail_accounts)
                extra = [a for a in brokered if a.get("account_id") != "default"]
                if extra:
                    self._connection = PodGmailConnection(
                        self._owner, account_id=str(extra[0]["account_id"])
                    )
                    return await self._connection.preflight_mail_read_status(user_id=user_id)
            main = self._connection._account_id or MAIN
            if status and any(box.gmail and box.key != main for box in await self.mailboxes()):
                return None  # Another mailbox can still answer. The answer names the lost one.
            return status
        except GmailMetadataError as exc:
            return exc.code if exc.code in MAIL_READ_ERROR_CODES else "unavailable"
        except Exception:  # noqa: BLE001 - storage failure never leaks store details
            return "unavailable"

    async def mail_places(
        self, *, user_id: str, require_access: Any, emails: list[tuple[str, str]]
    ) -> list[dict[str, Any] | None]:
        """Where the app opens each `(mailbox, message id)`, and the files on it."""
        from hushh_mcp.services.pod_mail_places import mail_places

        async def check() -> None:
            self.require_owner_session()
            await require_access()

        if user_id != self._owner:
            raise PermissionError("Email owner mismatch")
        return await mail_places(
            self._owner, emails, main=self._connection._credential, require_access=check
        )

    async def saved_mailboxes(
        self,
        *,
        user_id: str,
        consent_token: str,
        require_access: Any,
        address: str = "",
        since: float | None = None,
        before: float | None = None,
        threads_by_connection: dict[str, list[str]] | None = None,
        allowed_connections: frozenset[str] | None = None,
        wait: float | None = None,
    ) -> tuple[list[Any], bytes] | None:
        """What the Mail page found in every mailbox, and the key that opens its links."""
        from api.routes.one.pod_todo_sources import private_workspace_model
        from hushh_mcp.services.byoc_key_custody import resolve_pod_log_key
        from hushh_mcp.services.pod_mail_saved_findings import saved_mailboxes

        async def check() -> None:
            self.require_owner_session()
            await require_access()

        await check()
        if user_id != self._owner:
            raise PermissionError("Email owner mismatch")
        await store.ensure_loaded()
        brokered = await store.read_login(_brokered_gmail_accounts)
        logins = await store.read_login(store.mail_account_credentials)
        local = {held.account_id or "default" for held in logins}
        uncached = any(
            (account.get("account_id") or "default") not in local for account in brokered
        )
        boxes = (
            None
            if uncached
            or before is not None
            or threads_by_connection is not None
            or allowed_connections is not None
            else await saved_mailboxes(
                self._owner,
                check=check,
                consent_token=consent_token,
                model_factory=private_workspace_model,
                address=address,
                since=since,
                **({} if wait is None else {"wait": wait}),
            )
        )
        if boxes is None and since is None:
            return None
        key = await asyncio.to_thread(resolve_pod_log_key)
        if boxes is None and since is not None:
            # A new mailbox, broker-held login or one-off older read. No
            # durable sync settings can be changed by an ordinary chat turn.
            from hushh_mcp.services.pod_mail_saved_findings import live_mailboxes

            boxes = await live_mailboxes(
                self._owner,
                check=check,
                consent_token=consent_token,
                model_factory=private_workspace_model,
                address=address,
                since=int(since),
                before=int(before) if before else None,
                key=key,
                mailboxes=await self.mailboxes(),
                threads_by_connection=threads_by_connection,
                allowed_connections=allowed_connections,
            )
        await check()
        return (boxes, key) if boxes else None

    def metadata_reader(
        self, *, gmail: Any, user_id: str, require_access: Any, expect_account: str = ""
    ) -> GmailMetadataReader:
        self.require_owner_session()
        if user_id != self._owner or gmail is not self:
            raise PermissionError("Email owner mismatch")
        return self.bound_reader(self._connection, user_id, require_access, expect_account)

    def bound_reader(
        self,
        connection: PodGmailConnection,
        user_id: str,
        require_access: Any,
        expect_account: str = "",
        *,
        expected_credential_id: str | None = None,
    ) -> GmailMetadataReader:
        """Bind at construction, before opening a specific offered message."""
        if expected_credential_id is not None:
            self.require_owner_session()
            if user_id != self._owner or connection._owner != user_id:
                raise PermissionError("Email owner mismatch")
        bound_ref: list[str | None] = [None]
        try:
            held = connection._credential()
        except GmailMetadataError as exc:
            if exc.code == "retryable" and not expect_account:
                held = None
            else:
                raise
        if expected_credential_id is not None and (
            not expected_credential_id
            or held is None
            or held.credential_id != expected_credential_id
            or store.effective_credential_status(held) != store.STATUS_CONNECTED
            or not _satisfies(held, "read")
        ):
            raise GmailMetadataError("connection_changed")
        if expect_account and (held is None or held.account_subject != expect_account):
            raise GmailMetadataError("connection_changed")
        bound_ref[0] = held.credential_id if held else None

        async def authorized() -> None:
            self.require_owner_session()
            await require_access()
            await store.ensure_loaded()
            current = await store.read_login(connection._credential)
            if bound_ref[0] is None and current is not None and not expect_account:
                bound_ref[0] = current.credential_id
            if bound_ref[0] and (current is None or current.credential_id != bound_ref[0]):
                raise GmailMetadataError("connection_changed")

        return PodLocalMetadataReader(
            gmail=connection,
            user_id=user_id,
            require_access=authorized,
            expect_account=expect_account or None,
            expose_message_links=True,
        )

    async def mailboxes(self) -> list[Mailbox]:
        """The main mailbox, then every other one the owner connected for reading."""
        self.require_owner_session()
        await store.ensure_loaded()
        main_id = self._connection._account_id
        found, absent = None, False
        try:
            found = await store.read_login(self._connection._credential)
            absent = found is None
        except GmailMetadataError:
            pass  # It could not be looked up just now, so the read itself says why.
        main = Mailbox(
            main_id or MAIN,
            found.account_email if found else "",
            self._connection,
            login=MailboxLogin.capture(found) if found else None,
        )
        others: dict[str, Mailbox] = {}
        for held in store.mail_account_credentials():
            if found and held.credential_id == found.credential_id:
                continue
            status = store.effective_credential_status(held)
            if not held.account_id and not (found and status == store.STATUS_NEEDS_REAUTH):
                continue
            # When another mailbox stands in for a lost main one, the lost one is still named.
            key = store.public_account_id(held) if held.account_id else held.credential_id
            if status == store.STATUS_NEEDS_REAUTH:
                others[key] = Mailbox(key, held.account_email or "", None, "reconnect_required")
            elif status == store.STATUS_CONNECTED and _satisfies(held, "read"):
                connection = PodGmailConnection(self._owner, local_grant=held)
                others[key] = Mailbox(
                    key, held.account_email or "", connection, login=MailboxLogin.capture(held)
                )
        for item in await store.read_login(_brokered_gmail_accounts, True):
            key = str(item.get("account_id") or "")
            email = str(item.get("google_email") or "").strip()
            if key == main.key:
                main = replace(main, email=main.email or email, login=main.login or MailboxLogin())
            elif key and not item.get("connected"):
                others.setdefault(key, Mailbox(key, email, None, "reconnect_required"))
            elif key and key != MAIN:
                connection = PodGmailConnection(self._owner, account_id=key)
                others.setdefault(key, Mailbox(key, email, connection, login=MailboxLogin()))
        # One address can be connected twice. It is read once, by a login that still works.
        boxes: dict[str, Mailbox] = {}
        for box in [*([] if absent and others else [main]), *others.values()]:
            same = box.email.casefold() or box.key
            if same not in boxes or (box.gmail and not boxes[same].gmail):
                boxes[same] = box
        return [
            replace(box, gmail=box.gmail.for_mailbox(box)) if box.gmail and box.login else box
            for box in boxes.values()
        ]

    def all_mail_reader(
        self,
        *,
        gmail: Any,
        user_id: str,
        require_access: Any,
        expect_account: str = "",
        mailbox: str = "",
    ) -> Any:
        """The chat's reader: every mailbox, unless ids or the owner name one."""
        if expect_account:
            return self.metadata_reader(
                gmail=gmail,
                user_id=user_id,
                require_access=require_access,
                expect_account=expect_account,
            )
        self.require_owner_session()
        if user_id != self._owner or gmail is not self:
            raise PermissionError("Email owner mismatch")
        return AllMailReader(
            port=self, user_id=user_id, require_access=require_access, only=mailbox
        )

    def _context(self) -> tuple[Any, str]:
        from hushh_mcp.services.pod_mail_observation import MailObservationContext
        from hushh_mcp.services.pod_session_authority import expected_environment

        credential = _held(self._connection._account_id)
        if credential is None and not self._connection._account_id:
            extra = [a for a in _brokered_gmail_accounts() if a.get("account_id") != "default"]
            if extra:
                fallback_id = str(extra[0]["account_id"])
                self._connection = PodGmailConnection(self._owner, account_id=fallback_id)
                credential = _held(fallback_id)
        if credential is None:
            raise GmailMetadataError("connect_required")
        context = MailObservationContext(
            owner_id=self._owner,
            pod_id=(os.environ.get("HUSSH_ID") or "").strip(),
            service_uid=f"pod-gmail:{credential.credential_id}",
            scope_digest=self._scope_digest,
            environment=expected_environment() or "pod",
        )
        return context, credential.credential_id

    async def _read(self, user_id: str, **options: Any) -> dict:
        self.require_owner_session()
        if user_id != self._owner:
            raise PermissionError("Email owner mismatch")
        await store.ensure_loaded()
        from hushh_mcp.services.pod_email_read import EmailReadOptions, read_email_metadata

        query = EmailReadOptions.model_validate(options)
        try:
            context, bound = await store.read_login(self._context)

            async def still_bound() -> None:
                held = await store.read_login(_held, self._connection._account_id)
                if held is None or held.status != store.STATUS_CONNECTED:
                    raise GmailMetadataError("connection_changed")
                if held.credential_id != bound:
                    raise GmailMetadataError("connection_changed")

            projection: dict = await read_email_metadata(
                self._owner,
                query,
                service=self._connection,
                context=context,
                require_access=still_bound,
                reader_factory=PodLocalMetadataReader,
            )
            if query.operation in {"search", "list_recent"} and _hosted_ace_brokered_gmail():
                active_slot = self._connection._account_id or "default"
                extras = [
                    a
                    for a in await store.read_login(_brokered_gmail_accounts)
                    if str(a.get("account_id") or "") not in {"", active_slot}
                ]
                if extras:
                    from hushh_mcp.services.pod_mail_observation import MailObservationContext
                    from hushh_mcp.services.pod_session_authority import expected_environment

                    sem = asyncio.Semaphore(_EXTRA_ACCOUNT_CONCURRENCY)

                    async def _read_extra(
                        extra_acct: dict[str, Any],
                    ) -> tuple[str, dict[str, Any] | None]:
                        extra_id = str(extra_acct["account_id"])
                        extra_email = str(extra_acct.get("google_email") or "").strip()
                        extra_conn = PodGmailConnection(self._owner, account_id=extra_id)
                        extra_cred = await store.read_login(_held, extra_id)
                        if extra_cred is None or extra_cred.status != store.STATUS_CONNECTED:
                            return extra_email, None
                        extra_cred_id = extra_cred.credential_id
                        extra_ctx = MailObservationContext(
                            owner_id=self._owner,
                            pod_id=(os.environ.get("HUSSH_ID") or "").strip(),
                            service_uid=f"pod-gmail:{extra_cred_id}",
                            scope_digest=self._scope_digest,
                            environment=expected_environment() or "pod",
                        )

                        async def extra_bound(
                            cid: str = extra_cred_id, aid: str = extra_id
                        ) -> None:
                            cur = await store.read_login(_held, aid)
                            if (
                                cur is None
                                or cur.status != store.STATUS_CONNECTED
                                or cur.credential_id != cid
                            ):
                                raise GmailMetadataError("connection_changed")

                        async with sem:
                            try:
                                async with asyncio.timeout(_EXTRA_ACCOUNT_TIMEOUT_S):
                                    extra_proj = await read_email_metadata(
                                        self._owner,
                                        query,
                                        service=extra_conn,
                                        context=extra_ctx,
                                        require_access=extra_bound,
                                        reader_factory=PodLocalMetadataReader,
                                    )
                            except Exception:  # noqa: BLE001
                                return extra_email, None
                        return extra_email, extra_proj

                    extra_results = await asyncio.gather(*(_read_extra(a) for a in extras))
                    target_key = (
                        "items"
                        if "items" in projection
                        else ("messages" if "messages" in projection else None)
                    )
                    if target_key and isinstance(projection.get(target_key), list):
                        for extra_email, extra_proj in extra_results:
                            if not isinstance(extra_proj, dict):
                                continue
                            extra_items = extra_proj.get("items") or extra_proj.get("messages")
                            if not isinstance(extra_items, list):
                                continue
                            for item in extra_items:
                                if isinstance(item, dict):
                                    tagged = dict(item)
                                    if extra_email and "account_email" not in tagged:
                                        tagged["account_email"] = extra_email
                                    projection[target_key].append(tagged)
            return projection
        except GmailMetadataError as exc:
            # Exactly the codes the hub door returns as 409s; everything else is one state.
            if query.operation not in {"nudges", "search"} and exc.code in MAIL_READ_ERROR_CODES:
                raise GmailMetadataError(exc.code) from None
            raise self._unavailable() from None
        except PermissionError:
            raise
        except Exception:  # noqa: BLE001 - provider and store detail never reach the model
            raise self._unavailable() from None

    @staticmethod
    def _unavailable() -> PodSpecialistInformationUnavailable:
        trace = current_dependency_trace()
        if trace is not None:
            trace.record_unavailable("email")
        return PodSpecialistInformationUnavailable("email")


def email_read_port(
    owner_user_id: str, scope_token: str, turn_token: str = "", verifier: Any = None
) -> PodEmailReadPort:
    """The local port in every owner-cloud agent; the hosted pod uses its hub door.

    An owner-cloud agent whose own login store cannot be read stays local too and
    answers unavailable: falling back to the hub would put this person's mail on the
    hub. A missing login asks the owner to connect on their agent. The
    local port serves only an owner-session turn (:func:`owner_session_turn`); a turn
    the hub admitted gets a local port that refuses, never the hub door.
    """
    from hushh_mcp.services.pod_owner_cloud import personal_sandbox_workspace_runtime

    if personal_sandbox_workspace_runtime():
        session = owner_session_turn(turn_token, verifier)
        return PodLocalEmailReadPort(owner_user_id, owner_session=session)
    return PodEmailReadPort(owner_user_id, scope_token)


def current_calendar_mail_grant(owner_id: str, credential_id: str, account: str) -> bool:
    from hushh_mcp.services.pod_owner_cloud import owner_cloud_agent, pod_owner_user_id

    if not owner_cloud_agent() or not owner_id or owner_id != pod_owner_user_id():
        return False
    held = _held()
    return bool(
        held
        and held.credential_id == credential_id
        and held.account_subject == account
        and held.status == store.STATUS_CONNECTED
        and _satisfies(held, "read")
    )


async def calendar_mail_source(
    *, owner_id: str, credential_id: str, account: str, message_id: str, require_access: Any
) -> tuple[dict[str, Any], str]:
    async def authorized() -> None:
        await require_access()
        if not await store.read_login(
            current_calendar_mail_grant, owner_id, credential_id, account
        ):
            raise GmailMetadataError("connection_changed")

    await authorized()
    port = PodLocalEmailReadPort(owner_id, owner_session=True)
    reader = await store.read_login(
        port.metadata_reader,
        gmail=port,
        user_id=owner_id,
        require_access=authorized,
        expect_account=account,
    )
    message = await reader.reply_source(message_id)
    await authorized()
    return message, port._connection._email


__all__ = [
    "HubTableRefused",
    "PodGmailConnection",
    "PodLocalEmailReadPort",
    "email_read_port",
    "owner_session_turn",
]
