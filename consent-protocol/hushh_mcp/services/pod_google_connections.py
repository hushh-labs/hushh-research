"""Google Calendar inside the owner's own agent: its own login, its own proposal log.

``GoogleCalendarService`` asks two things of its surroundings: an access token for a
service at a level (``connections.access_token``) and somewhere to keep a prepared
change until the owner confirms it (``proposals``). On the hub both are database
rows. In an agent that runs in the owner's own cloud:

* :class:`PodGoogleConnections` answers ``access_token`` from the login sealed to the
  agent (``PodGoogleTokenSource``), scope-narrowed to the level asked for;
* :class:`PodCalendarProposalStore` keeps the plan in the owner's own sealed log
  (``pod_action_proposals``), claimed once by the owner's confirmation.

:func:`pod_calendar_service` builds that service, and only inside an owner-cloud
agent; everywhere else it returns None and the hub's service is used unchanged.
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from datetime import UTC, datetime
from typing import Any, Literal, Optional

from hushh_mcp.services import pod_connector_credentials as credentials
from hushh_mcp.services.google_calendar_account_status import (
    CALENDAR_ACCOUNT_LIMIT,
    account_coverage,
    calendar_account_capacity,
)
from hushh_mcp.services.google_calendar_meeting_grant import CalendarGrantIdentity
from hushh_mcp.services.google_calendar_service import GoogleCalendarService
from hushh_mcp.services.google_connection_service import (
    _SERVICE_SCOPES,
    GoogleConnectionError,
    _scopes_cover,
)
from hushh_mcp.services.pod_action_proposals import PodActionProposalStore, pod_action_proposals
from hushh_mcp.services.pod_connector_tokens import (
    CREDENTIALS_UNAVAILABLE,
    NEEDS_REAUTH,
    NOT_CONNECTED,
    PROVIDER_UNREACHABLE,
    SCOPE_NOT_GRANTED,
    ConnectorTokenError,
    brokered_access_token,
    google_token_source,
)

#: Typed grant failures may offer owner reauthorization. HTTP status alone must
#: never turn an owner mismatch or provider outage into a connection directive.
_STATUS = {
    NOT_CONNECTED: 401,
    NEEDS_REAUTH: 401,
    CREDENTIALS_UNAVAILABLE: 503,
    PROVIDER_UNREACHABLE: 502,
}
_REASONS = {
    NOT_CONNECTED: "google_not_connected",
    NEEDS_REAUTH: "google_reauthorization_required",
    SCOPE_NOT_GRANTED: "google_permission_required",
}
_SERVICES = frozenset({"calendar", "gmail", "drive"})


def _pod_owner() -> str:
    from hushh_mcp.services.pod_owner_cloud import pod_owner_user_id  # noqa: PLC0415

    return str(pod_owner_user_id())


class PodGoogleConnections:
    """``GoogleConnectionService.access_token``'s contract, from the agent's own login."""

    db = None

    def __init__(
        self,
        *,
        token_source: Any = None,
        owner_user_id: str = "",
        account_id: str = "default",
        expected_email: str | None = None,
        local_only: bool = False,
    ) -> None:
        self._source = token_source
        self._local_only = local_only
        self._owner = owner_user_id
        self._account_id = (account_id or "default").strip() or "default"
        self._expected_email = expected_email.strip().casefold() if expected_email else None
        self.credential_id: Optional[str] = None

    @property
    def account_id(self) -> str:
        """Expose active account slot for GoogleCalendarService booking and execute checks."""
        return self._account_id

    @staticmethod
    def _hosted_ace_brokered() -> bool:
        from hushh_mcp.services.pod_hub_client import hub_base_url  # noqa: PLC0415
        from hushh_mcp.services.pod_owner_cloud import (  # noqa: PLC0415
            hosted_ace_runtime,
            owner_cloud_agent,
        )

        return bool(hosted_ace_runtime() and not owner_cloud_agent() and hub_base_url())

    def for_calendar_account(
        self, account_id: str, *, expected_email: str | None = None
    ) -> PodGoogleConnections:
        return PodGoogleConnections(
            token_source=self._source,
            owner_user_id=self._owner,
            account_id=account_id,
            expected_email=expected_email,
            local_only=self._local_only,
        )

    def _local_sealed_credential(
        self, service: str, target_account: str | None = None
    ) -> credentials.ConnectorCredential | None:
        from hushh_mcp.services.pod_mail_accounts import public_account_id  # noqa: PLC0415

        acct = (target_account or self._account_id or "default").strip() or "default"
        try:
            all_local = credentials.connector_account_credentials(service, include_hub_bridge=False)
        except credentials.ConnectorCredentialsUnavailable:
            raise GoogleConnectionError("Google connection unavailable", status_code=503) from None
        if not all_local:
            return None
        held: credentials.ConnectorCredential | None
        if acct == "default" and service == "calendar":
            held = next((item for item in all_local if not item.account_id), None)
        elif acct == "default":
            held = (
                next(
                    (
                        item
                        for item in all_local
                        if not item.account_id
                        and credentials.effective_credential_status(item)
                        == credentials.STATUS_CONNECTED
                    ),
                    None,
                )
                or next(
                    (
                        item
                        for item in all_local
                        if credentials.effective_credential_status(item)
                        == credentials.STATUS_CONNECTED
                    ),
                    None,
                )
                or next((item for item in all_local if not item.account_id), all_local[0])
            )
        else:
            held = next(
                (
                    item
                    for item in all_local
                    if public_account_id(item) == acct or item.account_id == acct
                ),
                None,
            )
        if (
            held is not None
            and self._expected_email
            and held.account_email
            and held.account_email.casefold() != self._expected_email
        ):
            raise GoogleConnectionError(
                "Calendar connection changed",
                status_code=409,
                reason_code="calendar_account_mismatch",
            )
        return held

    async def calendar_accounts_status(
        self, *, user_id: str, include_pictures: bool = False
    ) -> dict[str, Any]:
        from hushh_mcp.services.pod_mail_accounts import (  # noqa: PLC0415
            public_account_id,
        )

        del include_pictures
        if not user_id or user_id != (self._owner or _pod_owner()):
            return {"accounts": [], "account_limit": CALENDAR_ACCOUNT_LIMIT}
        await credentials.ensure_loaded()
        local_creds: tuple[credentials.ConnectorCredential, ...] = ()
        try:
            local_creds = credentials.connector_account_credentials(
                "calendar", include_hub_bridge=False
            )
        except credentials.ConnectorCredentialsUnavailable:
            raise GoogleConnectionError("Calendar inventory unavailable", status_code=503) from None
        if local_creds:
            accounts = [
                {
                    "account_id": "default" if not item.account_id else public_account_id(item),
                    "google_email": item.account_email or None,
                    "status": item.status,
                    "connected": item.status == credentials.STATUS_CONNECTED,
                }
                for item in local_creds
            ]
            primary = next((item for item in accounts if item["account_id"] == "default"), {})
            return {
                "configured": True,
                "connected": bool(primary.get("connected")),
                "status": str(primary.get("status") or "disconnected"),
                **(
                    {"google_email": primary["google_email"]} if primary.get("google_email") else {}
                ),
                "accounts": accounts,
                "account_limit": CALENDAR_ACCOUNT_LIMIT,
                **account_coverage(len(accounts)),
            }
        if not self._hosted_ace_brokered():
            st = await self.status(user_id=user_id, service="calendar")
            accounts = (
                [
                    {
                        "account_id": "default",
                        "google_email": st.get("google_email"),
                        "status": st.get("status", "disconnected"),
                        "connected": bool(st.get("connected")),
                    }
                ]
                if st.get("status") != "disconnected"
                else []
            )
            return {**st, "accounts": accounts, "account_limit": 1}
        import asyncio  # noqa: PLC0415

        from hushh_mcp.services.pod_hub_client import (  # noqa: PLC0415
            PodHubClient,
            PodHubUnavailable,
        )

        try:
            body = await asyncio.to_thread(
                PodHubClient().broker_google_connector_token,
                service="calendar",
                action="accounts",
            )
        except PodHubUnavailable as exc:
            raise GoogleConnectionError(
                "Google Calendar accounts unavailable", status_code=503
            ) from exc
        accounts = [a for a in (body.get("accounts") or []) if isinstance(a, dict)]
        default_acc = next((a for a in accounts if a.get("account_id") == "default"), None)
        return {
            "configured": True,
            "connected": bool(default_acc and default_acc.get("connected")),
            "status": str((default_acc or {}).get("status") or "disconnected"),
            "google_email": (default_acc or {}).get("google_email"),
            "accounts": accounts,
            "account_limit": calendar_account_capacity({"account_limit": body.get("accountLimit")}),
            **account_coverage(
                len(accounts),
                calendar_account_capacity({"account_limit": body.get("accountLimit")}),
            ),
        }

    def _brokered_additional_grant(self, service: str) -> credentials.ConnectorCredential | None:
        if self._account_id == "default" or not self._hosted_ace_brokered():
            return None
        from hushh_mcp.services.pod_hub_client import (  # noqa: PLC0415
            PodHubClient,
            PodHubUnavailable,
        )

        try:
            body = PodHubClient().broker_google_connector_token(
                service=service,
                action="grant",
                account_id=self._account_id,
            )
        except PodHubUnavailable:
            raise GoogleConnectionError(
                "Google connection lookup unavailable", status_code=503
            ) from None
        status = str(body.get("status") or credentials.STATUS_ABSENT)
        if status not in {credentials.STATUS_CONNECTED, credentials.STATUS_NEEDS_REAUTH}:
            return None
        email = str(body.get("accountEmail") or "")
        if self._expected_email and email.casefold() != self._expected_email:
            raise GoogleConnectionError(
                "Calendar connection changed",
                status_code=409,
                reason_code="calendar_account_mismatch",
            )
        return credentials.ConnectorCredential(
            credential_id=str(body.get("credentialId") or f"hub-{service}:{self._account_id}"),
            connector_id=service,
            provider="google",
            account_subject=str(body.get("accountSubject") or ""),
            granted_scopes=tuple(str(s) for s in (body.get("grantedScopes") or ())),
            client_profile=credentials.HUB_BRIDGED_PROFILE,
            client_id="",
            generation=max(1, int(body.get("generation") or 1)),
            status=status,
            connected_at_ms=int(body.get("connectedAtMs") or 1),
            issued_at_ms=0,
            refresh_token="",
            account_id=self._account_id,
            account_email=email,
        )

    def require_current(self, service: str = "calendar") -> credentials.ConnectorCredential:
        if self._local_only:
            held = self._local_sealed_credential(service, self._account_id)
        elif self._account_id != "default":
            held = self._local_sealed_credential(service, self._account_id)
            if held is None:
                held = self._brokered_additional_grant(service)
        else:
            held = self._local_sealed_credential(service, "default")
            if held is None:
                try:
                    held = credentials.active_connector_credential(service)
                except credentials.ConnectorCredentialsUnavailable:
                    raise GoogleConnectionError(
                        "Google connection unavailable", status_code=503
                    ) from None
                if (
                    held is not None
                    and self._expected_email
                    and held.account_email
                    and held.account_email.casefold() != self._expected_email
                ):
                    raise GoogleConnectionError(
                        "Calendar connection changed",
                        status_code=409,
                        reason_code="calendar_account_mismatch",
                    )
        held_status = credentials.effective_credential_status(held)
        if held is None or held_status != credentials.STATUS_CONNECTED:
            raise GoogleConnectionError(
                "Connect Google first",
                status_code=401,
                reason_code=_REASONS[
                    NEEDS_REAUTH
                    if held and held_status == credentials.STATUS_NEEDS_REAUTH
                    else NOT_CONNECTED
                ],
            )
        if self.credential_id is not None and held.credential_id != self.credential_id:
            raise GoogleConnectionError("Google connection changed; review again", status_code=409)
        self.credential_id = held.credential_id
        return held

    def _owner_credential(
        self, user_id: str, service: str
    ) -> credentials.ConnectorCredential | None:
        if not user_id or user_id != (self._owner or _pod_owner()) or service not in _SERVICES:
            return None
        if self._local_only:
            return self._local_sealed_credential(service, self._account_id)
        if self._account_id != "default":
            local_held = self._local_sealed_credential(service, self._account_id)
            return (
                local_held if local_held is not None else self._brokered_additional_grant(service)
            )
        local_default = self._local_sealed_credential(service, "default")
        if local_default is not None:
            return local_default
        try:
            return credentials.active_connector_credential(service)
        except credentials.ConnectorCredentialsUnavailable:
            raise GoogleConnectionError("Google connection unavailable", status_code=503) from None

    async def read_grant_binding(
        self, *, user_id: str, service: Literal["drive", "calendar"]
    ) -> tuple[str, ...] | None:
        await credentials.ensure_loaded()
        held = await credentials.read_login(self._owner_credential, user_id, service)
        required = set(_SERVICE_SCOPES.get(service, {}).get("read", ()))
        if (
            held is None
            or held.status != credentials.STATUS_CONNECTED
            or not required
            or not _scopes_cover(set(held.granted_scopes), required)
        ):
            return None
        # Refresh rotates generation without changing the approved account/grant.
        # Reconnect, revocation or scope changes must invalidate an in-flight read.
        return (
            user_id,
            service,
            held.credential_id,
            held.account_subject,
            str(held.connected_at_ms),
            *sorted(held.granted_scopes),
        )

    async def read_calendar_grant_identity(
        self, *, user_id: str, account_id: str = "default"
    ) -> Any:
        """The agent's own Calendar login as the one grant a meeting read is checked against."""
        if account_id != self._account_id:
            return None
        binding = await self.read_grant_binding(user_id=user_id, service="calendar")
        held = await credentials.read_login(self._owner_credential, user_id, "calendar")
        subject = held.account_subject if held else None
        if not binding or not subject:
            return None
        return CalendarGrantIdentity(user_id, account_id, str(subject), binding)

    async def has_service_scope(self, *, user_id: str, service: str, scope: str) -> bool:
        await credentials.ensure_loaded()
        held = await credentials.read_login(self._owner_credential, user_id, service)
        return bool(
            held
            and held.status == credentials.STATUS_CONNECTED
            and _scopes_cover(set(held.granted_scopes), {scope})
        )

    async def status(self, *, user_id: str, service: str) -> dict[str, Any]:
        await credentials.ensure_loaded()
        held = await credentials.read_login(self._owner_credential, user_id, service)
        connected = bool(held and held.status == credentials.STATUS_CONNECTED)
        # The hub's service names the connected account in this answer, and Invitations and RSVPs
        # refuse to read or answer for an account they cannot name. The login already records it
        # (it is what the owner sees on the Calendar account chip); a login with none stays unnamed.
        email = held.account_email if connected and held and held.account_email else None
        return {
            "connected": connected,
            "status": held.status if held else "disconnected",
            **({"google_email": email} if email else {}),
        }

    async def access_token(
        self,
        *,
        user_id: str,
        service: Any,
        access_level: Literal["read", "manage"],
        account_id: str | None = None,
    ) -> str:
        if not user_id or user_id != (self._owner or _pod_owner()):
            raise GoogleConnectionError("Google connection owner mismatch", status_code=403)
        if service not in _SERVICES:
            # Contacts never borrow this door; they have their own in-agent reader.
            raise GoogleConnectionError("Google service unavailable here", status_code=403)
        await credentials.ensure_loaded()
        target_account = (account_id or self._account_id or "default").strip() or "default"
        local_target = self._local_sealed_credential(service, target_account)
        if self._local_only:
            if target_account != self._account_id:
                return await self.for_calendar_account(target_account).access_token(
                    user_id=user_id, service=service, access_level=access_level
                )
            return await self._local_access_token(service, access_level)
        brokered = target_account != "default" and local_target is None
        if brokered and not self._hosted_ace_brokered():
            raise GoogleConnectionError(
                "Additional Calendar accounts are unavailable in this runtime.",
                status_code=422,
                reason_code="calendar_account_unavailable",
            )
        if brokered and target_account != self._account_id:
            return await self.for_calendar_account(target_account).access_token(
                user_id=user_id, service=service, access_level=access_level
            )
        held = await credentials.read_login(self.require_current, service)
        slot_account_id = local_target.account_id if local_target is not None else ""
        try:
            if brokered:
                token, _ = await brokered_access_token(held, access_level)
            else:
                source = self._source if self._source is not None else google_token_source()
                if slot_account_id:
                    token = str(
                        await source.access_token(service, access_level, account_id=slot_account_id)
                    )
                else:
                    token = str(await source.access_token(service, access_level))
        except ConnectorTokenError as exc:
            status = _STATUS.get(exc.code, 403)
            raise GoogleConnectionError(
                "Google connection is not ready on your agent",
                status_code=status,
                reason_code=_REASONS.get(exc.code),
            ) from None
        await credentials.read_login(self.require_current, service)
        return token

    async def meeting_drive_token(
        self, *, user_id: str, grant: CalendarGrantIdentity, force_refresh: bool = False
    ) -> str | None:
        """Match the selected Calendar subject to its own independently sealed Drive login."""
        del force_refresh  # The local token source owns renewal.
        if (
            not user_id
            or user_id != (self._owner or _pod_owner())
            or grant.user_id != user_id
            or grant.account_id != self._account_id
            or not grant.provider_subject
        ):
            return None
        await credentials.ensure_loaded()
        # Keep Calendar's credential_id pinned. Drive has its own connector slot
        # and cannot be resolved by the Calendar account ID or email address.
        for held in credentials.connector_account_credentials("drive", include_hub_bridge=False):
            if (
                held.account_subject == grant.provider_subject
                and credentials.effective_credential_status(held) == credentials.STATUS_CONNECTED
            ):
                drive = self.for_calendar_account(held.account_id or "default")
                drive.credential_id = held.credential_id
                return await drive.access_token(
                    user_id=user_id, service="drive", access_level="read"
                )
        return None

    async def _local_access_token(self, service: str, access_level: str) -> str:
        held = await credentials.read_login(self.require_current, service)
        source = self._source if self._source is not None else google_token_source()
        try:
            token = await source.access_token(
                service, access_level, account_id=held.account_id, local_only=True
            )
        except ConnectorTokenError as exc:
            raise GoogleConnectionError(
                "Google connection is not ready on your agent",
                status_code=_STATUS.get(exc.code, 403),
                reason_code=_REASONS.get(exc.code),
            ) from None
        current = await credentials.read_login(self.require_current, service)
        if current.credential_id != held.credential_id:
            raise GoogleConnectionError("Google Calendar connection changed", status_code=409)
        return str(token)

    async def calendar_list_access_token(
        self, *, user_id: str, account_id: str | None = None
    ) -> str:
        if user_id != (self._owner or _pod_owner()):
            raise GoogleConnectionError("Google connection owner mismatch", status_code=403)
        await credentials.ensure_loaded()
        target_account = (account_id or self._account_id or "default").strip() or "default"
        if account_id is not None and target_account != self._account_id:
            return await self.for_calendar_account(target_account).calendar_list_access_token(
                user_id=user_id
            )
        if self._local_only:
            return await self._local_access_token("calendar", "read_calendar_list")
        local_target = self._local_sealed_credential("calendar", target_account)
        if target_account != "default" and local_target is None:
            return await self.access_token(
                user_id=user_id,
                service="calendar",
                access_level="read",
                account_id=target_account,
            )
        held = await credentials.read_login(self.require_current, "calendar")
        slot_account_id = local_target.account_id if local_target is not None else held.account_id
        source = self._source if self._source is not None else google_token_source()
        try:
            if slot_account_id:
                token = str(
                    await source.access_token(
                        "calendar", "read_calendar_list", account_id=slot_account_id
                    )
                )
            else:
                token = str(await source.access_token("calendar", "read_calendar_list"))
        except ConnectorTokenError as exc:
            raise GoogleConnectionError(
                "Google Calendar list access is unavailable",
                status_code=_STATUS.get(exc.code, 403),
                reason_code="calendar_list_permission_required"
                if exc.code == SCOPE_NOT_GRANTED
                else _REASONS.get(exc.code),
            ) from None
        await credentials.read_login(self.require_current, "calendar")
        return token


class PodCalendarProposalStore:
    """``CalendarProposalStore`` over the owner's own log (kind ``calendar``)."""

    KIND = "calendar"

    def __init__(
        self,
        store: Optional[PodActionProposalStore] = None,
        connections: Optional[PodGoogleConnections] = None,
    ) -> None:
        self._store = store
        self._connections = connections or PodGoogleConnections()

    def _proposals(self) -> PodActionProposalStore:
        return self._store if self._store is not None else pod_action_proposals()

    async def purge(self, *, user_id: str) -> None:
        # Expiry is checked on every claim; an append-only log has nothing to delete.
        return None

    async def issue(
        self, *, user_id: str, action: str, plan: dict[str, Any], expected_etag: Optional[str]
    ) -> tuple[str, datetime]:
        await credentials.ensure_loaded()
        bound = (await credentials.read_login(self._connections.require_current)).credential_id
        issued = await self._proposals().issue(
            kind=self.KIND,
            owner_id=user_id,
            payload={
                "action": action,
                "plan": plan,
                "expected_event_etag": expected_etag,
                "credential_id": bound,
            },
        )
        await credentials.read_login(self._connections.require_current)
        expires_at = datetime.fromtimestamp(issued["expires_at_ms"] / 1000, tz=UTC)
        return issued["proposal_id"], expires_at

    async def supersede(
        self, *, user_id: str, proposal_id: str, expire: bool = True
    ) -> Optional[str]:
        return await self._proposals().supersede(
            proposal_id=proposal_id, owner_id=user_id, kind=self.KIND, expire=expire
        )

    async def claim(self, *, user_id: str, proposal_id: str) -> Optional[dict[str, Any]]:
        await credentials.ensure_loaded()
        payload = await self._proposals().claim(
            proposal_id=proposal_id, owner_id=user_id, kind=self.KIND
        )
        if not payload or not isinstance(payload.get("plan"), dict):
            return None
        plan_account_id = str(payload["plan"].get("account_id") or "").strip()
        if (
            plan_account_id
            and plan_account_id != "default"
            and self._connections._account_id == "default"
        ):
            self._connections._account_id = plan_account_id
        self._connections.credential_id = str(payload.get("credential_id") or "")
        try:
            await credentials.read_login(self._connections.require_current)
        except GoogleConnectionError:
            await self._proposals().settle(proposal_id=proposal_id, status="failed")
            raise
        return {
            "action": payload.get("action"),
            "plan": dict(payload["plan"]),
            "expected_event_etag": payload.get("expected_event_etag"),
        }

    async def finish(self, *, user_id: str, proposal_id: str, executed: bool) -> None:
        await self._proposals().settle(
            proposal_id=proposal_id, status="executed" if executed else "failed"
        )

    async def finish_with_receipt(
        self,
        *,
        user_id: str,
        proposal_id: str,
        receipt: dict[str, Any],
        calendar_event_id: str | None = None,
    ) -> None:
        await self._proposals().settle(
            proposal_id=proposal_id,
            status="executed",
            calendar_event_id=calendar_event_id,
            receipt=receipt,
        )

    async def executed_receipt(self, *, user_id: str, proposal_id: str) -> Optional[dict[str, Any]]:
        return await self._proposals().executed_receipt(
            proposal_id=proposal_id, owner_id=user_id, kind=self.KIND
        )

    async def record_calendar_reply(self, **receipt: Any) -> bool:
        return await self._proposals().record_calendar_reply(**receipt)

    async def finish_confirmed_chat_booking(self, *, proposal_id: str, event_id: str) -> None:
        await self._proposals().settle(
            proposal_id=proposal_id, status="executed", calendar_event_id=event_id
        )

    async def recent_calendar_booking(self, *, owner_id: str, conversation_id: str) -> dict | None:
        return await self._proposals().recent_calendar_booking(
            owner_id=owner_id, conversation_id=conversation_id
        )

    async def forget_executed(self, *, user_id: str, proposal_id: str) -> None:
        # Settled is final: the plan stays sealed in the owner's own log, never readable
        # again by a claim, and never anywhere Hussh can read it.
        return None


def calendar_runs_locally() -> bool:
    """True inside an owner-cloud pod or activated Personal Sandbox: Calendar runs locally."""
    from hushh_mcp.services.pod_owner_cloud import (  # noqa: PLC0415
        personal_sandbox_workspace_runtime,
    )

    return bool(personal_sandbox_workspace_runtime())


def calendar_reads_via_door() -> bool:
    """Compatibility facade for the tool-runtime Calendar admission port."""
    from hushh_mcp.one_adk.pod_connector_tools import calendar_reads_via_door as admitted

    return admitted()


async def calendar_turn_refusal(tool_context: Any) -> Optional[dict[str, Any]]:
    """Compatibility facade for the tool-runtime Calendar owner check."""
    from hushh_mcp.one_adk.pod_connector_tools import calendar_turn_refusal as refusal

    return await refusal(tool_context)


def pod_calendar_service(account_id: str = "default") -> Any:
    """A ``GoogleCalendarService`` on the agent's own login and log, or None off owner cloud.

    ``account_id`` names one of the owner's own held Calendar accounts. It is never a way to reach
    another login: an account the pod does not hold is refused when the service is first used.
    """
    if not calendar_runs_locally():
        return None
    connections = PodGoogleConnections(account_id=account_id)
    return PodCalendarService(
        connections=connections, proposals=PodCalendarProposalStore(connections=connections)
    )


class PodCalendarService(GoogleCalendarService):
    """One Calendar operation, fenced to the credential with which it started."""

    connections: PodGoogleConnections

    supports_primary_fallback: bool = True

    async def list_calendars(
        self,
        *,
        user_id: str,
        max_results: int = 50,
        page_token: str | None = None,
        expected_binding: tuple[str, ...] | None = None,
        include_hidden_invitations: bool = False,
        fallback_to_primary: bool = False,
    ) -> dict[str, Any]:
        """List subscribed calendars, degrading cleanly to primary when requested by chat tools."""
        await credentials.ensure_loaded()
        try:
            return dict(
                await super().list_calendars(
                    user_id=user_id,
                    max_results=max_results,
                    page_token=page_token,
                    expected_binding=expected_binding,
                    include_hidden_invitations=include_hidden_invitations,
                )
            )
        except GoogleConnectionError as exc:
            if (
                not fallback_to_primary
                or exc.reason_code != "calendar_list_permission_required"
                or page_token
            ):
                raise
            held = await credentials.read_login(self.connections.require_current, "calendar")
            binding = await self.connections.read_grant_binding(user_id=user_id, service="calendar")
            if binding is None:
                raise
            if expected_binding is not None and binding != expected_binding:
                raise GoogleConnectionError(
                    "Google Calendar connection changed",
                    status_code=409,
                    reason_code="calendar_connection_changed",
                ) from None
            return {
                "calendars": [
                    {
                        "id": "primary",
                        "name": held.account_email or "Primary calendar",
                        "primary": True,
                        "access_role": "owner",
                        "time_zone": None,
                        "selected": True,
                    }
                ],
                "returned_count": 1,
                "truncated": False,
                "primary_only_fallback": True,
                "note": (
                    "Showing your primary Google Calendar because this grant does not yet include "
                    "secondary calendar list access. Reconnect Calendar anytime to view additional "
                    "calendars."
                ),
            }

    async def execute(
        self,
        *,
        user_id: str,
        proposal_id: str,
        account_id: str | None = None,
        client_review_contract: int | None = None,
        before_create: Callable[[], Awaitable[None]] | None = None,
    ) -> dict[str, Any]:
        """Execute a confirmed Calendar proposal with multi-account and cold-pod alignment."""
        await credentials.ensure_loaded()
        resolved_account = (account_id or "default").strip() or "default"
        if isinstance(self.proposals, PodCalendarProposalStore):
            pending = await self.proposals._proposals().peek(
                proposal_id=proposal_id, owner_id=user_id, kind=PodCalendarProposalStore.KIND
            )
            if isinstance(pending, dict) and isinstance(pending.get("plan"), dict):
                plan_account = str(pending["plan"].get("account_id") or "").strip()
                if account_id is not None and account_id != (plan_account or "default"):
                    raise GoogleConnectionError(
                        "Calendar account changed. Review again.",
                        status_code=409,
                        reason_code="calendar_account_mismatch",
                    )
                if plan_account and plan_account != "default":
                    self.connections._account_id = plan_account
                    resolved_account = plan_account
            else:
                prior = await self.proposals.executed_receipt(
                    user_id=user_id, proposal_id=proposal_id
                )
                if isinstance(prior, dict):
                    prior_account = str(prior.get("account_id") or "default").strip() or "default"
                    if account_id is not None and account_id != prior_account:
                        raise GoogleConnectionError(
                            "Calendar account changed. Review again.",
                            status_code=409,
                            reason_code="calendar_account_mismatch",
                        )
                    if prior_account != "default":
                        self.connections._account_id = prior_account
                        resolved_account = prior_account
        return dict(
            await super().execute(
                user_id=user_id,
                proposal_id=proposal_id,
                account_id=resolved_account,
                client_review_contract=client_review_contract,
                before_create=before_create,
            )
        )

    async def _request(self, **options: Any) -> dict[str, Any]:
        result = await super()._request(**options)
        try:
            await credentials.read_login(self.connections.require_current)
        except GoogleConnectionError:
            if options.get("method") != "GET" and options.get("access") != "read":
                raise GoogleConnectionError(
                    "Calendar change outcome is unknown; check Calendar before retrying",
                    status_code=502,
                ) from None
            raise
        return dict(result)


__all__ = [
    "PodCalendarProposalStore",
    "PodGoogleConnections",
    "calendar_reads_via_door",
    "calendar_turn_refusal",
    "calendar_runs_locally",
    "pod_calendar_service",
]
