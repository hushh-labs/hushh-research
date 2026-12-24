"""Exact provider references only; live per-file checks, no ingestion or PKM writes."""

from __future__ import annotations

import asyncio
import json
from collections.abc import Set as AbstractSet
from datetime import UTC, datetime, timedelta
from http.client import HTTPSConnection
from urllib.parse import urlencode
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import httpx
from opentelemetry.instrumentation.utils import suppress_instrumentation

from hushh_mcp.services.calendar_insights_service import CalendarInsightsService
from hushh_mcp.services.calendar_meeting_common import ArtifactUnavailable
from hushh_mcp.services.calendar_meeting_download import browse_file_access, source_url
from hushh_mcp.services.calendar_meeting_provider import collect_meet_pages, meet_request
from hushh_mcp.services.connector_feature_admission import connector_feature_enabled
from hushh_mcp.services.external_connector_oauth_service import get_external_connector_oauth_service
from hushh_mcp.services.google_calendar_meeting_grant import (
    CALENDAR_SHARED_DRIVE_METADATA_SCOPE,
    MEETING_SCOPES,
)
from hushh_mcp.services.google_connection_service import (
    CALENDAR_MEET_DRIVE_READ_SCOPE,
    CALENDAR_MEET_READ_SCOPE,
    CalendarGrantIdentity,
)
from hushh_mcp.services.google_drive_adapter import (
    LIVE_POLICY_HASH as LIVE_POLICY_HASH,
)
from hushh_mcp.services.google_drive_adapter import DriveReadError, GoogleDriveAdapter

MEET_SCOPES = {CALENDAR_MEET_READ_SCOPE, "https://www.googleapis.com/auth/meetings.space.created"}


# What "Allow recording and notes access" asks for, and nothing broader.
_UPGRADE_SCOPES = frozenset(MEETING_SCOPES | {CALENDAR_SHARED_DRIVE_METADATA_SCOPE})


def _drive_error_state(error: DriveReadError, granted: AbstractSet[str] = frozenset()) -> str:
    if str(error) == "reconnect_required":
        return "temporarily_unavailable"
    if error.status_code == 403:
        reason = error.provider_reason or "resource_denied"
        if reason == "scope_insufficient":
            # A missing scope is cured by OAuth only while the account still lacks part of what
            # the upgrade grants; otherwise another consent changes nothing and the denial is
            # the file's, so never send the person around an OAuth loop for it.
            return "resource_denied" if _UPGRADE_SCOPES <= granted else "permission_required"
        return reason
    if error.status_code == 404:
        # Drive answers 404, not 403, when an account cannot read an existing file ("the user
        # doesn't have read access to a file, or the file doesn't exist"). The file was linked
        # from this exact occurrence, so as for a 403 the next step is the organizer's; filing
        # it as "unavailable" would read as no file at all, which is not what was found.
        return "resource_denied"
    if str(error) == "operation_not_allowed":
        return "resource_denied"
    if str(error) == "identity_not_verified":
        return "account_mismatch"
    if error.retryable or str(error) == "provider_response_invalid":
        return "temporarily_unavailable"
    return "unavailable"


async def inspect_token(token, subject):
    # Fixed HTTPS origin, no redirects or request-URL telemetry. The bearer query
    # is never handed to a general URL opener or a logging HTTP client.
    def read():
        connection = HTTPSConnection("oauth2.googleapis.com", timeout=8)
        try:
            with suppress_instrumentation():
                connection.request("GET", "/tokeninfo?" + urlencode({"access_token": token}))
                response = connection.getresponse()
                if response.status in (400, 401):
                    raise ArtifactUnavailable("token_rejected")
                if response.status != 200:
                    raise ValueError()
                raw = response.read(65537)
                if len(raw) > 65536:
                    raise ValueError()
                return json.loads(raw)
        finally:
            connection.close()

    try:
        info = await asyncio.to_thread(read)
        if info.get("sub") != subject:
            raise ArtifactUnavailable("account_mismatch")
        if int(info.get("expires_in", 0)) <= 0:
            raise ArtifactUnavailable("token_rejected")
        return set(info.get("scope", "").split())
    except ArtifactUnavailable:
        raise
    except Exception:
        raise ArtifactUnavailable("temporarily_unavailable") from None


def _fold_availability(states, artifacts, discovery):
    for kind in ("recording", "notes", "transcript"):
        files = [a for a in artifacts if a["kind"] == kind and not a.get("linked_only")]
        if files:
            if any(file["state"] == "available" for file in files):
                states[kind] = "available"
                continue
            states[kind] = next(
                (
                    state
                    for state in (
                        "permission_required",
                        "account_mismatch",
                        "provider_configuration",
                        "provider_policy",
                        "resource_denied",
                        "temporarily_unavailable",
                        "source_changed",
                        "unavailable",
                    )
                    if any(a["state"] == state for a in files)
                ),
                files[0]["state"],
            )
        else:
            states.setdefault(kind, discovery if discovery != "checked" else "unavailable")


class CalendarMeetingArtifacts:
    def __init__(self, insights=None, drive=None, oauth=None):
        self.insights = insights or CalendarInsightsService()
        self.drive = drive or GoogleDriveAdapter()
        # Browse uses the selected Calendar grant. Legacy chat retains its
        # separately verified Drive connector authority.
        self.oauth = oauth or get_external_connector_oauth_service().drive()

    async def _selected_token(
        self, user_id, grant, *, force_refresh=False, approved=False, with_scopes=False
    ):
        """Verify the selected account's live scopes, refreshing one rejected bearer."""
        await self.insights.calendar._check_read_binding(user_id, grant.binding)
        token = await self.insights.calendar.connections.access_token(
            user_id=user_id,
            service="calendar",
            access_level="read",
            **({"force_refresh": True} if force_refresh else {}),
        )
        try:
            scopes = await inspect_token(token, grant.provider_subject)
        except ArtifactUnavailable as error:
            if error.state != "token_rejected":
                raise
            if force_refresh:
                raise ArtifactUnavailable("temporarily_unavailable") from None
            token = await self.insights.calendar.connections.access_token(
                user_id=user_id, service="calendar", access_level="read", force_refresh=True
            )
            try:
                scopes = await inspect_token(token, grant.provider_subject)
            except ArtifactUnavailable as second:
                raise ArtifactUnavailable(
                    "temporarily_unavailable" if second.state == "token_rejected" else second.state
                ) from None
        await self.insights.calendar._check_read_binding(user_id, grant.binding)
        metadata_scopes = {
            CALENDAR_SHARED_DRIVE_METADATA_SCOPE,
            "https://www.googleapis.com/auth/drive.metadata",
            "https://www.googleapis.com/auth/drive.readonly",
            "https://www.googleapis.com/auth/drive",
        }
        if (approved and not scopes.intersection(metadata_scopes)) or (
            not approved
            and (
                CALENDAR_MEET_READ_SCOPE not in scopes
                or CALENDAR_MEET_DRIVE_READ_SCOPE not in scopes
            )
        ):
            # CASA-safe reuse: when Calendar holds Calendar-only scopes, reuse the user's
            # already-consented Google Drive connector token (same Google subject, distinct grant)
            # instead of adding Drive/Meet scopes to Calendar OAuth.
            required_drive_scopes = (
                metadata_scopes
                if approved
                else {
                    "https://www.googleapis.com/auth/drive.readonly",
                    "https://www.googleapis.com/auth/drive",
                    CALENDAR_MEET_DRIVE_READ_SCOPE,
                }
            )
            drive_token, drive_scopes = await self._connected_drive_connector_token(
                user_id=user_id, grant=grant, force_refresh=force_refresh
            )
            if drive_token and drive_scopes.intersection(required_drive_scopes):
                return (drive_token, drive_scopes) if with_scopes else drive_token
            raise ArtifactUnavailable("permission_required")
        return (token, scopes) if with_scopes else token

    async def _connected_drive_connector_token(
        self, *, user_id: str, grant: CalendarGrantIdentity, force_refresh: bool = False
    ) -> tuple[str | None, set[str]]:
        """Silently reuse an already-connected Google Drive connector for the exact same subject."""
        try:
            connections = self.insights.calendar.connections
            resolve = getattr(connections, "meeting_drive_token", None)
            if resolve is not None:
                drive_token = await resolve(
                    user_id=user_id, grant=grant, force_refresh=force_refresh
                )
            else:
                drive_token = await connections.access_token(
                    user_id=user_id,
                    service="drive",
                    access_level="read",
                    **({"force_refresh": True} if force_refresh else {}),
                )
        except Exception:  # noqa: BLE001
            return None, set()
        if not isinstance(drive_token, str) or not drive_token.strip():
            return None, set()
        try:
            scopes = await inspect_token(drive_token, grant.provider_subject)
        except ArtifactUnavailable:
            return None, set()
        return drive_token, scopes

    async def discover_drive_shared_meeting_files(
        self,
        *,
        user_id: str,
        grant: CalendarGrantIdentity,
        title: str,
        start_iso: str | None = None,
        end_iso: str | None = None,
        time_zone: str | None = None,
    ) -> list[dict]:
        """Discover owned & organizer-shared workspace meeting recordings/notes via existing Drive ACLs.

        Zero new scopes: uses only an already-consented Drive connector token matching this exact
        Google subject, querying Drive's native `corpora=user` + `includeItemsFromAllDrives=true`
        so files shared with invitees by the organizer appear cleanly without bypassing Drive ACLs.
        """
        clean_title = " ".join(str(title or "").split()).strip()
        if len(clean_title) < 3 or not start_iso or not end_iso:
            return []
        # A series reuses its title. Bound discovery to the occurrence's civil
        # day(s), including a recording that finished after local midnight.
        try:
            start, end = datetime.fromisoformat(start_iso), datetime.fromisoformat(end_iso)
            if not start.tzinfo or not end.tzinfo or end <= start:
                return []
            zone = ZoneInfo(time_zone) if time_zone else start.tzinfo
            lower = start.astimezone(zone).replace(hour=0, minute=0, second=0, microsecond=0)
            upper = end.astimezone(zone).replace(hour=0, minute=0, second=0, microsecond=0)
            lower, upper = lower.astimezone(UTC), (upper + timedelta(days=1)).astimezone(UTC)
        except (TypeError, ValueError, ZoneInfoNotFoundError):
            return []
        token, scopes = await self._connected_drive_connector_token(user_id=user_id, grant=grant)
        if not token or not scopes:
            return []
        escaped = clean_title.replace("\\", "\\\\").replace("'", "\\'")[:80]
        query = (
            f"trashed = false and name contains '{escaped}' "
            f"and createdTime >= '{lower.isoformat()}' and createdTime < '{upper.isoformat()}' "
            "and (mimeType contains 'video/' or mimeType = 'application/vnd.google-apps.document' "
            "or mimeType = 'text/plain')"
        )
        list_fn = getattr(self.drive, "list_files", None)
        if not callable(list_fn):
            return []
        try:
            page = await list_fn(
                access_token=token,
                query=query,
                page_size=12,
                order_by="modifiedTime desc",
            )
        except Exception:  # noqa: BLE001
            return []
        files = page.get("files") if isinstance(page, dict) else None
        if not isinstance(files, list):
            return []
        discovered: list[dict] = []
        for item in files:
            if not isinstance(item, dict):
                continue
            file_id = str(item.get("id") or "").strip()
            name = str(item.get("name") or "").strip()
            mime = str(item.get("mimeType") or "").strip()
            if not file_id or clean_title.casefold() not in " ".join(name.split()).casefold():
                continue
            try:
                created = datetime.fromisoformat(item.get("createdTime", ""))
                if not lower <= created < upper:
                    continue
            except (TypeError, ValueError):
                continue
            lowered = name.lower()
            kind = (
                "transcript"
                if "transcript" in lowered
                else "recording"
                if mime.startswith("video/") or "recording" in lowered
                else "notes"
                if mime in {"application/vnd.google-apps.document", "text/plain"}
                else None
            )
            if not kind:
                continue
            discovered.append(
                {
                    "file_id": file_id,
                    "kind": kind,
                    "title": name[:200],
                    "mime_type": mime,
                    "url": item.get("webViewLink"),
                    "association": "drive_shared_workspace",
                    "provenance": "drive_connector",
                    "shared_with_me": bool(item.get("sharedWithMeTime") or item.get("sharingUser")),
                }
            )
        return discovered

    async def _meet(self, token, path, params=None):
        return await meet_request(token, path, params)

    async def _meet_pages(self, token, path, field, params=None, *, page_size=100):
        return await collect_meet_pages(self._meet, token, path, field, params, page_size=page_size)

    async def _references(
        self, user_id, grant: CalendarGrantIdentity, event, calendar_id, *, for_chat=False
    ):
        from hushh_mcp.services.calendar_meeting_references import meeting_references

        return await meeting_references(
            self,
            user_id,
            grant,
            event,
            calendar_id,
            for_chat=for_chat,
            inspect_token=inspect_token,
            meet_scopes=MEET_SCOPES,
        )

    async def _file_for_chat(self, user_id, grant: CalendarGrantIdentity, ref, *, content):
        from hushh_mcp.services.calendar_meeting_chat_file import chat_file

        return await chat_file(
            self,
            user_id,
            grant,
            ref,
            content=content,
            inspect_token=inspect_token,
            connector_feature_enabled=connector_feature_enabled,
            source_url=source_url,
        )

    async def _browse_file_facts(self, ref, token, check):
        source_kwargs = {"file_id": ref["file_id"], "access_token": token}
        if ref.get("resource_key"):
            source_kwargs["resource_key"] = ref["resource_key"]
        source_facts = await self.drive.get_file_facts(**source_kwargs)
        await check()
        facts = source_facts
        target_kwargs = source_kwargs
        shortcut_source = source_facts["mimeType"] == "application/vnd.google-apps.shortcut"
        if shortcut_source:
            shortcut = source_facts.get("shortcutDetails") or {}
            target_id = shortcut.get("targetId")
            if not isinstance(target_id, str):
                raise ArtifactUnavailable("unverified")
            target_kwargs = {"file_id": target_id, "access_token": token}
            if shortcut.get("targetResourceKey"):
                target_kwargs["resource_key"] = shortcut["targetResourceKey"]
            facts = await self.drive.get_file_facts(**target_kwargs)
            await check()
            if facts["mimeType"] != shortcut.get("targetMimeType"):
                raise ArtifactUnavailable("source_changed")
        return source_facts, facts, source_kwargs, target_kwargs, shortcut_source

    async def _preview_browse_note(self, ref, token, check, result, shortcut_source):
        if shortcut_source:
            result["preview_state"] = "unavailable"
            return
        try:
            before = await self.drive.get_metadata(
                file_id=ref["file_id"],
                access_token=token,
                require_app_authorized=False,
                require_genai_eligibility=False,
            )
            await check()
            text_mime, raw = await self.drive.read_live_bytes(
                file_id=ref["file_id"], mime_type=before.mime_type, access_token=token
            )
            await check()
            after = await self.drive.get_metadata(
                file_id=ref["file_id"],
                access_token=token,
                require_app_authorized=False,
                require_genai_eligibility=False,
            )
            await check()
            if before != after:
                raise ArtifactUnavailable("source_changed")
            if text_mime in {"text/plain", "text/markdown"}:
                note = raw.decode("utf-8")
                result.update(
                    text=note[:40000],
                    truncated=len(note) > 40000,
                    text_format="markdown" if text_mime == "text/markdown" else "plain",
                )
            else:
                result["preview_state"] = "unsupported_format"
        except (DriveReadError, UnicodeError, ArtifactUnavailable):
            result["preview_state"] = "unavailable"

    async def _file(self, user_id, grant: CalendarGrantIdentity, ref, *, content, for_chat=False):
        if for_chat:
            return await self._file_for_chat(user_id, grant, ref, content=content)
        public_ref = {key: value for key, value in ref.items() if key != "resource_key"}
        result = {**public_ref, "state": "permission_required"}
        scopes: set[str] = set()
        try:

            async def check():
                await self.insights.calendar._check_read_binding(user_id, grant.binding)

            await check()
            approved = ref.get("provenance") == "approved_request"
            token, scopes = await self._selected_token(
                user_id, grant, approved=approved, with_scopes=True
            )
            await check()
            try:
                (
                    source_facts,
                    facts,
                    source_kwargs,
                    target_kwargs,
                    shortcut_source,
                ) = await self._browse_file_facts(ref, token, check)
            except DriveReadError as error:
                if error.retryable:
                    await asyncio.sleep(0.2)
                    (
                        source_facts,
                        facts,
                        source_kwargs,
                        target_kwargs,
                        shortcut_source,
                    ) = await self._browse_file_facts(ref, token, check)
                elif str(error) != "reconnect_required":
                    raise
                else:
                    token, scopes = await self._selected_token(
                        user_id,
                        grant,
                        force_refresh=True,
                        approved=approved,
                        with_scopes=True,
                    )
                    (
                        source_facts,
                        facts,
                        source_kwargs,
                        target_kwargs,
                        shortcut_source,
                    ) = await self._browse_file_facts(ref, token, check)
            if shortcut_source:
                result["file_id"] = target_kwargs["file_id"]
            mime = facts["mimeType"]
            if (
                ref["kind"] == "recording"
                and not mime.startswith("video/")
                or ref["kind"] == "notes"
                and mime
                not in {"application/vnd.google-apps.document", "text/plain", "text/markdown"}
            ):
                raise ArtifactUnavailable("unsupported_format")
            file_resource_key = target_kwargs.get("resource_key") or facts.get("resourceKey")
            result.update(
                browse_file_access(
                    facts, ref, scopes, approved=approved, resource_key=file_resource_key
                )
            )
            # Which exact file content a later finding was read from: Drive's own version
            # and modification time, so a changed file can never be mistaken for the same one.
            stamp = [str(facts.get(key)) for key in ("version", "modifiedTime") if facts.get(key)]
            if stamp:
                result["revision"] = ":".join(stamp)[:96]
            if (
                content
                and not approved
                # A title/date candidate can be opened by the owner, but only
                # a directly linked file can supply text to a meeting brief.
                and ref.get("provenance") != "drive_connector"
                and ref["kind"] in {"notes", "transcript"}
                and result["can_download"]
            ):
                await self._preview_browse_note(ref, token, check, result, shortcut_source)
            # A file can stay viewable when download or text extraction is prohibited.
            if await self.drive.get_file_facts(**target_kwargs) != facts or (
                target_kwargs != source_kwargs
                and await self.drive.get_file_facts(**source_kwargs) != source_facts
            ):
                raise ArtifactUnavailable("source_changed")
            await check()
            return result
        except ArtifactUnavailable as error:
            return {**public_ref, "state": error.state}
        except DriveReadError as error:
            return {**public_ref, "state": _drive_error_state(error, scopes)}
        except (UnicodeError, httpx.HTTPError):
            return {**public_ref, "state": "temporarily_unavailable"}

    async def detail(
        self,
        *,
        user_id,
        calendar_id,
        event_id,
        expected_account_email=None,
        expected_grant=None,
        occurrence_id=None,
        date=None,
        time_zone=None,
        content=True,
        for_chat=False,
        include_approved=False,
    ):
        grant, event = await self.insights.raw_event(
            user_id=user_id,
            calendar_id=calendar_id,
            event_id=event_id,
            expected_account_email=expected_account_email,
            expected_grant=expected_grant,
            occurrence_id=occurrence_id,
            date=date,
            time_zone=time_zone,
        )
        drive_before = (
            await self.oauth.lifecycle.read(user_id=user_id, connector_id="google_drive")
            if for_chat
            else None
        )
        refs, discovery, states = await self._references(
            user_id, grant, event, calendar_id, for_chat=for_chat
        )
        if not for_chat and discovery in {
            "attendee_discovery_limited",
            "meet_discovery_denied",
            "permission_required",
            "unavailable",
        }:
            shared_refs = await self.discover_drive_shared_meeting_files(
                user_id=user_id,
                grant=grant,
                title=str(event.get("summary") or event.get("title") or ""),
                start_iso=(event.get("start") or {}).get("dateTime"),
                end_iso=(event.get("end") or {}).get("dateTime"),
                time_zone=time_zone,
            )
            seen_shared = {(item["file_id"], item["kind"]) for item in refs}
            for item in shared_refs:
                key = (item["file_id"], item["kind"])
                if key not in seen_shared:
                    refs.append(item)
                    seen_shared.add(key)
            if shared_refs:
                discovery = "checked"
        requests = []
        if include_approved and occurrence_id and not for_chat:
            from hushh_mcp.services.drive_sharing_service import DriveSharingService

            requests = await DriveSharingService().calendar_snapshots(
                user_id=user_id, account_id=grant.account_id, occurrence_id=occurrence_id
            )
            seen = {(item["file_id"], item["kind"]) for item in refs}
            for request in requests:
                for file in request["files"]:
                    key = (file["file_id"], file["kind"])
                    if key not in seen:
                        refs.append({**file, "provenance": "approved_request"})
                        seen.add(key)
        artifacts = []
        if len(refs) > 1000:
            discovery = "temporarily_unavailable"
            refs = refs[:1000]
        for ref in refs:
            artifacts.append(
                await self._file(user_id, grant, ref, content=content, for_chat=for_chat)
            )
        await self.insights.calendar._check_read_binding(user_id, grant.binding)
        if for_chat:
            drive_after = await self.oauth.lifecycle.read(
                user_id=user_id, connector_id="google_drive"
            )
            fence = ("connection_generation", "status", "validation_state", "verified_policy_hash")
            if tuple((drive_before or {}).get(key) for key in fence) != tuple(
                (drive_after or {}).get(key) for key in fence
            ):
                artifacts = [
                    {
                        "file_id": item["file_id"],
                        "kind": item["kind"],
                        "state": "permission_required",
                    }
                    for item in artifacts
                ]
        _fold_availability(states, artifacts, discovery)
        return {
            "availability": states,
            "event": self.insights.calendar._event_summary(event),
            "calendar_id": calendar_id,
            "discovery": discovery,
            "complete": len(refs) <= 1000
            and discovery in {"checked", "unavailable"}
            and all(a["state"] == "available" for a in artifacts),
            "artifacts": artifacts,
            "account_id": grant.account_id,
            "grant_id": expected_grant,
            **(
                {
                    "requests": [
                        {
                            key: value
                            for key, value in request.items()
                            if key not in {"recipient", "files"}
                        }
                        for request in requests
                    ]
                }
                if include_approved
                else {}
            ),
        }

    async def approved_status(self, *, user_id, **selection):
        """One exact occurrence's private request outcomes and selected-account reads."""
        grant, _ = await self.insights.raw_event(user_id=user_id, **selection)
        from hushh_mcp.services.drive_sharing_service import DriveSharingService

        requests = await DriveSharingService().calendar_snapshots(
            user_id=user_id,
            account_id=grant.account_id,
            occurrence_id=selection["occurrence_id"],
        )
        artifacts = []
        seen = set()
        for request in requests:
            for file in request["files"]:
                key = (file["file_id"], file["kind"])
                if key in seen:
                    continue
                seen.add(key)
                artifacts.append(
                    await self._file(
                        user_id, grant, {**file, "provenance": "approved_request"}, content=False
                    )
                )
        return {
            "occurrence_id": selection["occurrence_id"],
            "requests": [
                {key: value for key, value in request.items() if key not in {"recipient", "files"}}
                for request in requests
            ],
            "artifacts": [{"kind": item["kind"], "state": item["state"]} for item in artifacts],
        }
