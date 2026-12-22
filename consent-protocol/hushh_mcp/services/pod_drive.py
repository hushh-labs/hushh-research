"""Google Drive inside the owner's own agent, on the Drive login sealed to that agent.

The hub's Drive tools sit on four hub-only things, and an owner-cloud agent has none
of them. Each is refused here by name rather than quietly worked around:

* ``external_connector_*`` OAuth rows (``ExternalConnectorOAuthService.drive()``:
  ``current_credential``), where the hub keeps the Drive login;
* the connector lifecycle rows (``lifecycle.read``) the hub fences each call with;
* ``action_directive_ledger`` (``ActionDirectiveStore``), where a reviewed share or
  trash waits for the owner;
* ``validate_first_party_owner_token``, the hub's database check of an owner token.

In their place: the agent's own login (``PodGoogleTokenSource``, ``drive`` at
``read`` or ``manage``), a fence on that login's credential id, the owner's own sealed
log for reviewed writes (``pod_action_proposals``, kind ``drive``), and the owner's
own session for confirmation (``POST /api/one/pod/actions/{proposal_id}/confirm``).
The REST operations themselves (search, read, create, copy, move, comment, share,
trash) are ``GoogleDriveRestTransport``'s, unchanged.
"""

from __future__ import annotations

import json
import logging
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any, Optional

from hushh_mcp.services import pod_connector_credentials as store
from hushh_mcp.services.external_connector_google_oauth import DriveOAuthError
from hushh_mcp.services.external_mcp_client import ExternalMcpToolResult
from hushh_mcp.services.google_drive_rest_transport import (
    _WRITE_OPERATIONS,
    GoogleDriveRestTransport,
)
from hushh_mcp.services.google_drive_write_adapter import DriveWriteError
from hushh_mcp.services.pod_action_proposals import PodActionProposalStore, pod_action_proposals
from hushh_mcp.services.pod_connector_tokens import (
    NEEDS_REAUTH,
    NOT_CONNECTED,
    SCOPE_NOT_GRANTED,
    ConnectorTokenError,
    google_token_source,
)

logger = logging.getLogger(__name__)
DRIVE = "drive"
KIND = "drive"

#: Every hub table the hub's Drive tools read, refused in the agent (see the docstring).
HUB_TABLES_REFUSED: tuple[str, ...] = (
    "external_connector_oauth_credentials",
    "external_connector_lifecycle",
    "action_directive_ledger",
    "first_party_owner_tokens",
)


class HubDriveTableRefused(RuntimeError):
    """A hub Drive path asked for a hub table inside the owner's agent."""


class _HubOAuthRefused:
    """Stands where the hub's Drive OAuth service would be; any use is a refusal."""

    def __getattr__(self, name: str) -> Any:
        raise HubDriveTableRefused(f"{name} reads {', '.join(HUB_TABLES_REFUSED[:2])}")


def held_drive(account_id: str = "") -> Optional[store.ConnectorCredential]:
    """The agent's Drive login, or None. An unreadable store is ``connector_unavailable``."""
    try:
        if account_id:
            return store.active_connector_account(DRIVE, account_id, include_hub_bridge=True)
        primary = store.active_connector_credential(DRIVE)
        if primary is not None:
            return primary
        all_creds = store.connector_account_credentials(DRIVE, include_hub_bridge=True)
        return next(
            (item for item in all_creds if item.status == store.STATUS_CONNECTED),
            all_creds[0] if all_creds else None,
        )
    except store.ConnectorCredentialsUnavailable:
        raise DriveOAuthError("connector_unavailable", status_code=503) from None


def connected_drive_credentials(
    account_hint: str = "",
) -> list[store.ConnectorCredential]:
    from hushh_mcp.services.pod_mail_accounts import public_account_id  # noqa: PLC0415

    try:
        all_creds = [
            item
            for item in store.connector_account_credentials(DRIVE, include_hub_bridge=True)
            if item.status == store.STATUS_CONNECTED
        ]
    except store.ConnectorCredentialsUnavailable:
        raise DriveOAuthError("connector_unavailable", status_code=503) from None
    if not account_hint or not all_creds:
        return all_creds
    needle = account_hint.strip().casefold()
    if needle in {"default", "primary", "main"}:
        primary = next((item for item in all_creds if not item.account_id), all_creds[0])
        return [primary]
    matched = [
        item
        for item in all_creds
        if public_account_id(item).casefold() == needle
        or item.account_id.casefold() == needle
        or (item.account_email and item.account_email.casefold() == needle)
        or (item.account_email and needle in item.account_email.casefold())
    ]
    return matched


def _token_error(exc: ConnectorTokenError) -> DriveOAuthError:
    if exc.code in {NOT_CONNECTED, NEEDS_REAUTH}:
        return DriveOAuthError("reconnect_required", status_code=401)
    if exc.code == SCOPE_NOT_GRANTED:
        return DriveOAuthError("insufficient_scope", status_code=403)
    # A failed lookup or upstream outage says nothing about the owner's grant.
    return DriveOAuthError("connector_unavailable", status_code=503)


class PodDriveRestTransport(GoogleDriveRestTransport):
    """The hub transport's operations behind the agent's own Drive login."""

    def __init__(self, owner_user_id: str, *, token_source: Any = None, **adapters: Any) -> None:
        super().__init__(oauth=_HubOAuthRefused(), **adapters)
        self._owner = owner_user_id
        self._source = token_source

    async def _run_for_credential(
        self,
        before: store.ConnectorCredential,
        tool_name: str,
        clean_args: dict[str, Any],
        operations: dict[str, str],
        *,
        writes: bool,
        expected_generation: int | None = None,
    ) -> dict[str, Any]:
        if before.status != store.STATUS_CONNECTED:
            raise DriveOAuthError("reconnect_required", status_code=401)
        if expected_generation is not None and before.generation != expected_generation:
            raise DriveOAuthError("connection_changed", status_code=409)
        source = self._source if self._source is not None else google_token_source()
        try:
            level = "manage" if writes else "read"
            if before.account_id:
                token = str(await source.access_token(DRIVE, level, account_id=before.account_id))
            else:
                token = str(await source.access_token(DRIVE, level))
        except ConnectorTokenError as exc:
            raise _token_error(exc) from None
        ready = (
            await store.read_login(
                store.active_connector_credential, DRIVE, account_id=before.account_id
            )
            if before.account_id
            else await store.read_login(held_drive)
        )
        if (
            ready is None
            or ready.status != store.STATUS_CONNECTED
            or ready.credential_id != before.credential_id
        ):
            raise DriveOAuthError("connection_changed", status_code=409)
        payload: dict[str, Any] = await getattr(self, operations[tool_name])(clean_args, token)
        after = (
            await store.read_login(
                store.active_connector_credential, DRIVE, account_id=before.account_id
            )
            if before.account_id
            else await store.read_login(held_drive)
        )
        if (
            after is None
            or after.status != store.STATUS_CONNECTED
            or after.credential_id != before.credential_id
        ):
            if writes:
                # Sent under the login that was current then: never "failed", never retried.
                raise DriveWriteError("write_outcome_unknown", outcome_unknown=True)
            raise DriveOAuthError("connection_changed", status_code=409)
        return payload

    async def _fenced(
        self,
        user_id: str,
        tool_name: str,
        arguments: dict[str, Any],
        operations: dict[str, str],
        max_bytes: int,
        *,
        expected_generation: int | None = None,
    ) -> ExternalMcpToolResult:
        import asyncio  # noqa: PLC0415

        from hushh_mcp.services.google_drive_adapter import DriveReadError  # noqa: PLC0415
        from hushh_mcp.services.pod_mail_accounts import public_account_id  # noqa: PLC0415

        if not user_id or user_id != self._owner or tool_name not in operations:
            raise DriveOAuthError("connector_unavailable", status_code=403)
        if not isinstance(arguments, dict):
            raise DriveOAuthError("invalid_argument", status_code=400)
        clean_args = dict(arguments)
        raw_account_hint = clean_args.pop("account", None)
        account_hint = str(raw_account_hint).strip() if isinstance(raw_account_hint, str) else ""
        try:
            encoded = json.dumps(clean_args, allow_nan=False, ensure_ascii=False).encode("utf-8")
        except (TypeError, ValueError, RecursionError):
            raise DriveOAuthError("invalid_argument", status_code=400) from None
        if len(encoded) > max_bytes:
            raise DriveOAuthError("invalid_argument", status_code=400)
        writes = operations is _WRITE_OPERATIONS

        candidates = await store.read_login(connected_drive_credentials, account_hint)
        if account_hint and not candidates:
            raise DriveOAuthError("reconnect_required", status_code=401)
        if len(candidates) <= 1 or writes or expected_generation is not None:
            before = candidates[0] if candidates else await store.read_login(held_drive)
            if before is None or before.status != store.STATUS_CONNECTED:
                raise DriveOAuthError("reconnect_required", status_code=401)
            payload = await self._run_for_credential(
                before,
                tool_name,
                clean_args,
                operations,
                writes=writes,
                expected_generation=expected_generation,
            )
            return ExternalMcpToolResult(is_error=False, payload=payload, truncated=False)

        # Multi-account read fan-out / fallback across all connected Drive accounts
        listing_keys = {
            "search_files": "files",
            "list_recent_files": "files",
            "list_shared_drives": "drives",
        }
        row_key = listing_keys.get(tool_name)
        if row_key and not clean_args.get("pageToken"):
            results = await asyncio.gather(
                *(
                    self._run_for_credential(
                        cred, tool_name, dict(clean_args), operations, writes=False
                    )
                    for cred in candidates
                ),
                return_exceptions=True,
            )
            merged_rows: list[dict[str, Any]] = []
            seen_ids: set[str] = set()
            first_error: BaseException | None = None
            any_ok = False
            any_incomplete = False
            any_over_limit = False
            for cred, res in zip(candidates, results, strict=True):
                if isinstance(res, BaseException):
                    if first_error is None:
                        first_error = res
                    continue
                any_ok = True
                any_incomplete = any_incomplete or bool(res.get("incompleteSearch"))
                any_over_limit = any_over_limit or bool(res.get("overLimit"))
                acct_id = public_account_id(cred)
                for row in res.get(row_key) or []:
                    if not isinstance(row, dict):
                        continue
                    rid = str(row.get("id") or "")
                    dedupe_key = f"{acct_id}:{rid}" if rid else ""
                    if dedupe_key and dedupe_key in seen_ids:
                        continue
                    if dedupe_key:
                        seen_ids.add(dedupe_key)
                    tagged = dict(row)
                    tagged["accountId"] = acct_id
                    if cred.account_email:
                        tagged["accountEmail"] = cred.account_email
                    merged_rows.append(tagged)
            if not any_ok and first_error is not None:
                raise first_error
            if row_key == "files":
                merged_rows.sort(
                    key=lambda item: str(item.get("modifiedTime") or item.get("createdTime") or ""),
                    reverse=True,
                )
            merged_payload: dict[str, Any] = {
                row_key: merged_rows[:25],
                "nextPageToken": None,
                "overLimit": any_over_limit or len(merged_rows) > 25,
                "incompleteSearch": any_incomplete,
            }
            return ExternalMcpToolResult(is_error=False, payload=merged_payload, truncated=False)

        last_not_found: DriveReadError | None = None
        for cred in candidates:
            try:
                payload = await self._run_for_credential(
                    cred, tool_name, dict(clean_args), operations, writes=False
                )
                if (
                    cred.account_email
                    and isinstance(payload, dict)
                    and "accountEmail" not in payload
                ):
                    payload = {**payload, "accountEmail": cred.account_email}
                return ExternalMcpToolResult(is_error=False, payload=payload, truncated=False)
            except DriveReadError as err:
                if err.code == "source_unavailable":
                    last_not_found = err
                    continue
                raise
        if last_not_found is not None:
            raise last_not_found
        raise DriveOAuthError("reconnect_required", status_code=401)


def pod_drive_transport(owner_user_id: str) -> PodDriveRestTransport:
    return PodDriveRestTransport(owner_user_id)


def transport_for(owner_user_id: str, hub_transport: Any) -> GoogleDriveRestTransport:
    """The hub transport off-pod; inside a pod, only ever the agent's own login."""
    from hushh_mcp.runtime_settings import pod_mode

    return pod_drive_transport(owner_user_id) if pod_mode() else hub_transport()


async def pod_review(owner: str, conversation: str, action: str, exact: dict) -> PodDriveReview:
    """``drive_write_tools``' review step in the agent: the owner's log, not the ledger."""
    from hushh_mcp.one_adk.drive_write_tools import REVIEWED_ACTIONS

    return await propose_drive_review(
        owner_id=owner, action=action, tool_name=REVIEWED_ACTIONS[action][1], arguments=exact
    )


_POD_DRIVE_READ_TOOL_SCHEMAS: tuple[dict[str, Any], ...] = (
    {
        "name": "search_files",
        "description": (
            "Search Google Drive files by keyword text and optional typed filters "
            "(mimeType, owner, folderId, modifiedAfter, modifiedBefore) or a Drive query expression."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "text": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 200,
                    "description": "Plain-text filename or content keywords to search for (preferred over raw query).",
                },
                "mimeType": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 160,
                    "description": (
                        "Friendly type ('document', 'spreadsheet', 'presentation', 'folder', "
                        "'pdf', 'image', 'video', 'audio') or exact MIME type."
                    ),
                },
                "owner": {
                    "type": "string",
                    "enum": ["me", "shared_with_me", "any"],
                    "description": "Filter by file ownership.",
                },
                "modifiedAfter": {
                    "type": "string",
                    "maxLength": 40,
                    "description": "RFC3339 lower bound on modifiedTime.",
                },
                "modifiedBefore": {
                    "type": "string",
                    "maxLength": 40,
                    "description": "RFC3339 upper bound on modifiedTime.",
                },
                "folderId": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 200,
                    "description": "Filter to direct children of this Drive folder ID.",
                },
                "query": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 1800,
                    "description": "Drive query syntax (e.g. name contains 'Report'). Prefer 'text' for plain keywords.",
                },
                "driveId": {"type": "string", "minLength": 1, "maxLength": 200},
                "pageSize": {"type": "integer", "minimum": 1, "maximum": 25},
                "pageToken": {"type": "string", "maxLength": 1024},
                "orderBy": {
                    "type": "string",
                    "enum": ["modifiedTime desc", "createdTime desc"],
                },
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "list_recent_files",
        "description": "List recently modified non-trashed files in Google Drive.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "pageSize": {"type": "integer", "minimum": 1, "maximum": 25},
                "pageToken": {"type": "string"},
            },
        },
    },
    {
        "name": "get_file_metadata",
        "description": "Read metadata for one Google Drive file by fileId.",
        "inputSchema": {
            "type": "object",
            "required": ["fileId"],
            "properties": {
                "fileId": {"type": "string"},
                "resourceKey": {"type": "string"},
            },
        },
    },
    {
        "name": "read_file_content",
        "description": "Read the text contents of a supported Google Drive file by fileId.",
        "inputSchema": {
            "type": "object",
            "required": ["fileId"],
            "properties": {
                "fileId": {"type": "string"},
                "resourceKey": {"type": "string"},
            },
        },
    },
    {
        "name": "get_file_permissions",
        "description": "List sharing permissions for one Google Drive file by fileId.",
        "inputSchema": {
            "type": "object",
            "required": ["fileId"],
            "properties": {
                "fileId": {"type": "string"},
                "resourceKey": {"type": "string"},
            },
        },
    },
    {
        "name": "list_shared_drives",
        "description": "List Google Shared Drives available to the user.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "pageSize": {"type": "integer", "minimum": 1, "maximum": 25},
                "pageToken": {"type": "string"},
            },
        },
    },
)


async def discover_drive_tools(token_source: Any = None) -> list[dict[str, Any]]:
    """Drive's read tool schemas, served directly for pod REST transport without preview MCP egress."""
    from hushh_mcp.services.google_drive_rest_transport import REST_TOOLS

    source = token_source if token_source is not None else google_token_source()
    try:
        await source.access_token(DRIVE, "read")
    except ConnectorTokenError as exc:
        raise _token_error(exc) from None
    return [dict(tool) for tool in _POD_DRIVE_READ_TOOL_SCHEMAS if tool.get("name") in REST_TOOLS]


@dataclass(frozen=True)
class PodDriveReview:
    """The issued review, shaped like the hub ledger's answer the card is built from."""

    directive_id: str
    expires_at: datetime


async def propose_drive_review(
    *,
    owner_id: str,
    action: str,
    tool_name: str,
    arguments: dict[str, Any],
    proposals: Optional[PodActionProposalStore] = None,
) -> PodDriveReview:
    """Keep one reviewed share or trash in the owner's log, bound to this Drive login."""
    held = await store.read_login(held_drive)
    if held is None or held.status != store.STATUS_CONNECTED:
        raise DriveOAuthError("reconnect_required", status_code=401)
    issued = await (proposals or pod_action_proposals()).issue(
        kind=KIND,
        owner_id=owner_id,
        payload={
            "action": action,
            "tool": tool_name,
            "arguments": dict(arguments),
            "credential_id": held.credential_id,
        },
        ttl_s=300,
    )
    return PodDriveReview(
        issued["proposal_id"], datetime.fromtimestamp(issued["expires_at_ms"] / 1000, UTC)
    )


async def execute_drive_review(
    *,
    owner_id: str,
    proposal_id: str,
    transport: Optional[GoogleDriveRestTransport] = None,
    proposals: Optional[PodActionProposalStore] = None,
) -> dict[str, Any]:
    """Run one reviewed Drive write after the owner's own session confirmed it. Once."""
    from hushh_mcp.one_adk.drive_write_tools import REVIEWED_ACTIONS, normalized_arguments

    book = proposals or pod_action_proposals()
    proposal = await book.claim(proposal_id=proposal_id, owner_id=owner_id, kind=KIND)
    if not proposal:
        raise DriveOAuthError("connection_changed", status_code=409)
    status = "failed"
    try:
        action = str(proposal.get("action") or "")
        if action not in REVIEWED_ACTIONS or proposal.get("tool") != REVIEWED_ACTIONS[action][1]:
            raise DriveWriteError("invalid_argument")
        exact = normalized_arguments(action, proposal.get("arguments"))
        held = await store.read_login(held_drive)
        if held is None or held.credential_id != proposal.get("credential_id"):
            # Reviewed under another Drive login: refuse before anything is sent.
            raise DriveOAuthError("connection_changed", status_code=409)
        result = await (transport or pod_drive_transport(owner_id)).write_tool(
            user_id=owner_id, tool_name=REVIEWED_ACTIONS[action][1], arguments=exact
        )
        status = "executed"
        return {"status": "ok", "action": action, **result.payload}
    finally:
        await book.settle(proposal_id=proposal_id, status=status)


__all__ = [
    "HUB_TABLES_REFUSED",
    "HubDriveTableRefused",
    "PodDriveRestTransport",
    "PodDriveReview",
    "discover_drive_tools",
    "execute_drive_review",
    "held_drive",
    "pod_drive_transport",
    "pod_review",
    "propose_drive_review",
    "transport_for",
]
