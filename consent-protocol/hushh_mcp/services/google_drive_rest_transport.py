"""Live Drive reads over the GA Drive REST API, shaped like the Drive MCP tools.

Google's Drive MCP server is a Workspace developer preview. For this project it
lists tools but refuses every call ("The caller does not have permission"), so
no live grant on UAT ever passed verification, while the selected-file lane kept
working over the REST API. This transport keeps the live reader's contract (the
tool names, arguments and payload shapes) and the same owner, grant and
generation checks, and reads through that REST API.
"""

from __future__ import annotations

import json
import re
import time
from contextlib import asynccontextmanager, nullcontext
from datetime import UTC, datetime
from typing import Any

from hushh_mcp.services.connector_feature_admission import connector_feature_enabled
from hushh_mcp.services.document_delivery.background_source import content_evidence
from hushh_mcp.services.drive_document_processor import IsolatedDocumentParser
from hushh_mcp.services.drive_search_paging_config import (
    FILE_LIST_PAGE_SIZE_MAX,
    OWNER_SEARCH_PAGE_SIZE_MAX,
)
from hushh_mcp.services.drive_telemetry import CHANNEL, drive_logger, drive_stage
from hushh_mcp.services.external_connector_google_oauth import DriveOAuthError
from hushh_mcp.services.external_connector_oauth_service import get_external_connector_oauth_service
from hushh_mcp.services.external_mcp_client import ExternalMcpToolResult
from hushh_mcp.services.google_drive_adapter import (
    FILE_ID,
    LIVE_COLLECTION_CONTENT_LIMIT,
    LIVE_POLICY_HASH,
    RESOURCE_KEY,
    DriveReadError,
    GoogleDriveAdapter,
    query_has_full_text_term,
)
from hushh_mcp.services.google_drive_mcp_service import _search_metadata
from hushh_mcp.services.google_drive_write_adapter import (
    MAX_COMMENT_CHARS,
    MAX_CONTENT_BYTES,
    MUTATION_SENT,
    DriveWriteError,
    GoogleDriveWriteAdapter,
    bounded_text,
    file_id,
    file_name,
)

# Parse failures the owner can act on (unlock, use a text PDF, split a file,
# re-save a damaged or mis-encoded file). Only these codes leave the transport;
# every other one stays unsupported.
PARSE_REASONS = frozenset(
    {"encrypted_document", "no_extractable_text", "file_too_large", "invalid_document"}
)
_MAX_ARGUMENT_BYTES = 8_192
_MAX_QUERY_CHARS = 4_096
# A search may only rank by a file time, newest first; anything else is refused.
_SEARCH_ORDERS = frozenset({"modifiedTime desc", "createdTime desc"})
_TITLE = re.compile(r"\btitle (contains|=|!=) ")
# Drive refuses any orderBy on a query with a fullText term ("Sorting is not
# supported for queries with fullText terms. Results are always in descending
# relevance order."), so such a search sends no orderBy at all. The adapter's
# fence owns the detection and refuses a request that still carries both.
logger = drive_logger(__name__)


# Quoted values are opaque: compatibility field translation and operator
# detection must never rewrite a filename or mistake its words for syntax.
_QUERY_PARTS = re.compile(r"('(?:\\.|[^'\\])*')")
_DRIVE_QUERY_OPERATOR = re.compile(r"(?:\b(?:contains|in|has)\b|[!=<>])")


def has_full_text_term(query: str) -> bool:
    return query_has_full_text_term(query)


# Friendly type names the model can use instead of exact MIME types.
MIME_FAMILIES = {
    "document": "mimeType = 'application/vnd.google-apps.document'",
    "spreadsheet": "mimeType = 'application/vnd.google-apps.spreadsheet'",
    "presentation": "mimeType = 'application/vnd.google-apps.presentation'",
    "folder": "mimeType = 'application/vnd.google-apps.folder'",
    "pdf": "mimeType = 'application/pdf'",
    "image": "mimeType contains 'image/'",
    "video": "mimeType contains 'video/'",
    "audio": "mimeType contains 'audio/'",
}
_MIME_TYPE = re.compile(r"[a-z]{1,32}/[A-Za-z0-9.+-]{1,120}\Z")
_OWNERS = {"me": "'me' in owners", "shared_with_me": "sharedWithMe = true", "any": None}
_MAX_TEXT_CHARS = 200


def quote_literal(value: str) -> str:
    """One Drive ``q`` string literal: backslash and quote escaped, nothing else."""
    return "'" + value.replace("\\", "\\\\").replace("'", "\\'") + "'"


def full_text_literal(term: str) -> str:
    """A token or a quoted phrase, according to Drive's fullText grammar."""
    phrase = ('"' + term.replace('"', '\\"') + '"') if any(not c.isalnum() for c in term) else term
    return quote_literal(phrase)


def compile_search_terms(terms: list[str], *, title_only: bool = False) -> str:
    """Compile literal terms; token separators require a full-text phrase."""
    clauses = []
    for term in terms:
        title = f"title contains {quote_literal(term)}"
        clauses.append(
            title if title_only else f"({title} or fullText contains {full_text_literal(term)})"
        )
    return " and ".join(clauses)


def _rfc3339(value: object) -> str:
    if not isinstance(value, str) or not 10 <= len(value) <= 40:
        raise DriveOAuthError("invalid_argument", status_code=400)
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        raise DriveOAuthError("invalid_argument", status_code=400) from None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=UTC)
    return parsed.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def structured_query(arguments: dict[str, Any]) -> list[str]:
    """Drive REST ``q`` clauses from typed filters. Every value is escaped or enumerated.

    The model never has to write query syntax to filter by words, type, owner,
    folder or modified time; a raw ``query`` remains for the live reader.
    """
    clauses: list[str] = []
    text = arguments.get("text")
    if text is not None:
        if not isinstance(text, str) or not text.strip() or len(text) > _MAX_TEXT_CHARS:
            raise DriveOAuthError("invalid_argument", status_code=400)
        term = " ".join(text.split())
        clauses.append(
            f"(name contains {quote_literal(term)} or fullText contains {full_text_literal(term)})"
        )
    mime = arguments.get("mimeType")
    if mime is not None:
        if isinstance(mime, str) and mime in MIME_FAMILIES:
            clauses.append(MIME_FAMILIES[mime])
        elif isinstance(mime, str) and _MIME_TYPE.fullmatch(mime):
            clauses.append(f"mimeType = {quote_literal(mime)}")
        else:
            raise DriveOAuthError("invalid_argument", status_code=400)
    owner = arguments.get("owner")
    if owner is not None:
        if not isinstance(owner, str) or owner not in _OWNERS:
            raise DriveOAuthError("invalid_argument", status_code=400)
        if _OWNERS[owner]:
            clauses.append(str(_OWNERS[owner]))
    for key, operator in (("modifiedAfter", ">="), ("modifiedBefore", "<")):
        if arguments.get(key) is not None:
            clauses.append(f"modifiedTime {operator} {quote_literal(_rfc3339(arguments[key]))}")
    folder = arguments.get("folderId")
    if folder is not None:
        if not isinstance(folder, str) or not FILE_ID.fullmatch(folder):
            raise DriveOAuthError("invalid_argument", status_code=400)
        clauses.append(f"{quote_literal(folder)} in parents")
    return clauses


def rest_query(query: str) -> str:
    """Translate the Drive MCP query dialect to Drive REST v3 ``q``.

    The live reader only compiles title, fullText, mimeType, sharedWithMe and
    time clauses from validated terms, so only ``title`` and ``owner`` differ.
    If a caller passes bare keywords with no Drive query operators outside
    quoted literals, compile them safely as a name/fullText keyword clause
    instead of forwarding invalid ``q`` syntax to Drive REST v3.
    """
    parts = _QUERY_PARTS.split(query)
    if not any(_DRIVE_QUERY_OPERATOR.search(part) for part in parts[::2]):
        term = " ".join(query.split())
        if term:
            return (
                f"((name contains {quote_literal(term)} or fullText contains {full_text_literal(term)}))"
                " and trashed = false"
            )
    for index in range(0, len(parts), 2):
        parts[index] = _TITLE.sub(lambda match: f"name {match.group(1)} ", parts[index])
        if (
            index + 1 < len(parts)
            and parts[index + 1] == "'me'"
            and re.search(r"\bowner = $", parts[index])
        ):
            parts[index] = re.sub(r"\bowner = $", "", parts[index])
            parts[index + 1] += " in owners"
    translated = "".join(parts)
    return f"({translated}) and trashed = false"


def _provider_search_evidence(item: dict[str, Any]) -> dict[str, Any]:
    result = content_evidence(item)  # Bind provider facts and binary content identity.
    for field in ("modifiedByMeTime", "sharedWithMeTime", "viewedByMeTime"):
        value = item.get(field)
        if isinstance(value, str) and len(value) <= 64:
            result[field] = value
    image = item.get("imageMediaMetadata")
    if isinstance(image, dict) and isinstance(image.get("time"), str) and len(image["time"]) <= 64:
        result["imageMediaMetadata"] = {"time": image["time"]}
    version = item.get("version")
    if version is not None:
        if not isinstance(version, str) or not re.fullmatch(r"[0-9]{1,32}", version):
            raise DriveReadError("provider_response_invalid")
        result["version"] = version

    def person(value):
        if not isinstance(value, dict):
            raise DriveReadError("provider_response_invalid")
        projected = {}
        for key, limit in (("displayName", 256), ("emailAddress", 254)):
            field = value.get(key)
            if field is None:
                continue
            if (
                not isinstance(field, str)
                or len(field) > limit
                or any(ord(char) < 32 or ord(char) == 127 for char in field)
            ):
                raise DriveReadError("provider_response_invalid")
            if field:
                projected[key] = field
        return projected

    owners = item.get("owners")
    if owners is not None:
        if not isinstance(owners, list) or len(owners) > 20:
            raise DriveReadError("provider_response_invalid")
        result["owners"] = [person(owner) for owner in owners]
    if item.get("sharingUser") is not None:
        sharing_user = person(item["sharingUser"])
        if sharing_user:
            result["sharingUser"] = sharing_user
    return result


def _as_mcp_file(item: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": item.get("id"),
        "title": item.get("name"),
        "mimeType": item.get("mimeType"),
        "modifiedTime": item.get("modifiedTime"),
        "createdTime": item.get("createdTime"),
        **{key: item[key] for key in ("driveId", "resourceKey") if item.get(key) is not None},
        "viewUrl": item.get("webViewLink"),
        "shortcutDetails": item.get("shortcutDetails"),
        **_provider_search_evidence(item),
    }


class GoogleDriveRestTransport:
    def __init__(
        self, *, oauth=None, adapter=None, writer=None, parser=None, raw_prefix: bool = False
    ) -> None:
        if type(raw_prefix) is not bool:
            raise ValueError("invalid raw prefix mode")
        self._oauth = oauth or get_external_connector_oauth_service().drive()
        self.adapter = adapter or GoogleDriveAdapter()
        self.writer = writer or GoogleDriveWriteAdapter()
        self._parser = parser if parser is not None else IsolatedDocumentParser()
        self._raw_prefix = raw_prefix

    async def probe(self, *, access_token: str) -> None:
        """Prove the granted owner can search Drive before the grant is verified."""
        try:
            page = await self.adapter.list_files(
                access_token=access_token, query="trashed = false", page_size=1
            )
        except DriveReadError as error:
            code = "reconnect_required" if str(error) == "reconnect_required" else None
            raise DriveOAuthError(
                code or "connector_unavailable", status_code=401 if code else 502
            ) from None
        # An account with no files still proves search works: zero files is fine.
        if not isinstance(page.get("files", []), list):
            raise DriveOAuthError("connector_unavailable", status_code=502)

    async def read_tool(
        self, *, user_id: str, tool_name: str, arguments: dict[str, Any]
    ) -> ExternalMcpToolResult:
        return await self._fenced(user_id, tool_name, arguments, _OPERATIONS, _MAX_ARGUMENT_BYTES)

    async def read_owner_search_page(
        self, *, user_id: str, tool_name: str, arguments: dict[str, Any]
    ) -> ExternalMcpToolResult:
        """Larger metadata pages for the checkpointed owner scanner only.

        Agent-facing ``read_tool`` retains its 25-row response contract. This
        path has the same owner/grant fence and only admits the two listing
        operations used by the durable scanner.
        """
        return await self._fenced(
            user_id, tool_name, arguments, _OWNER_SEARCH_OPERATIONS, _MAX_ARGUMENT_BYTES
        )

    async def read_group_index_tool(
        self,
        *,
        user_id: str,
        tool_name: str,
        arguments: dict[str, Any],
        expected_generation: int,
    ) -> ExternalMcpToolResult:
        """Internal background reads: job-bound grant and explicit processor failures."""
        return await self._fenced(
            user_id,
            tool_name,
            arguments,
            _GROUP_INDEX_OPERATIONS,
            _MAX_ARGUMENT_BYTES,
            expected_generation=expected_generation,
        )

    @asynccontextmanager
    async def owner_search_session(self):
        """Share connections within one bounded search, never credentials or authority."""
        session = getattr(self.adapter, "read_session", nullcontext)
        async with session():
            yield

    async def write_tool(
        self,
        *,
        user_id: str,
        tool_name: str,
        arguments: dict[str, Any],
        expected_generation: int | None = None,
    ) -> ExternalMcpToolResult:
        """One owner write through the same live-grant fence as every read.

        Callers own review: sharing and trashing reach here only from the
        reviewed-proposal executor, never from a model tool call, and pass the
        connection generation the owner reviewed under. Once the request has
        left for Google, any failure is an unknown outcome, never a plain
        error, so nothing downstream retries it into a duplicate.
        """
        sent = {"sent": False}
        marker = MUTATION_SENT.set(sent)
        try:
            return await self._fenced(
                user_id,
                tool_name,
                arguments,
                _WRITE_OPERATIONS,
                _MAX_WRITE_ARGUMENT_BYTES,
                expected_generation=expected_generation,
            )
        except DriveWriteError as error:
            if sent["sent"] and not error.outcome_unknown and not error.provider_answered:
                raise DriveWriteError("write_outcome_unknown", outcome_unknown=True) from None
            raise
        except Exception:
            if sent["sent"]:
                raise DriveWriteError("write_outcome_unknown", outcome_unknown=True) from None
            raise
        finally:
            MUTATION_SENT.reset(marker)

    def _owner_admission_scope(self, user_id, row):
        """Bind pacing to the authenticated credential generation and its fence."""

        async def generation_current():
            current = await self._oauth.lifecycle.read(user_id=user_id, connector_id="google_drive")
            if (
                not current
                or current["connection_generation"] != row["connection_generation"]
                or current["status"] != "connected"
                or current["verified_policy_hash"] != LIVE_POLICY_HASH
            ):
                raise DriveReadError("connection_changed")

        from contextlib import nullcontext

        from hushh_mcp.services.drive_rest_admission import owner_scope

        db = getattr(self._oauth.lifecycle, "db", None)
        admission_scope = (
            owner_scope(
                db=db,
                owner=user_id,
                generation=row["connection_generation"],
                require_current=generation_current,
            )
            if db is not None
            else nullcontext()
        )
        return admission_scope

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
        if not user_id or not isinstance(tool_name, str) or tool_name not in operations:
            raise DriveOAuthError("connector_unavailable", status_code=403)
        if not isinstance(arguments, dict):
            raise DriveOAuthError("invalid_argument", status_code=400)
        try:
            if (
                len(json.dumps(arguments, allow_nan=False, ensure_ascii=False).encode("utf-8"))
                > max_bytes
            ):
                raise ValueError("oversized")
        except (TypeError, ValueError, RecursionError):
            raise DriveOAuthError("invalid_argument", status_code=400) from None
        if not connector_feature_enabled("google_drive_live", user_id):
            raise DriveOAuthError("connector_unavailable", status_code=403)
        with drive_stage(logger, "credential") as credential_stage:
            row, credential = await self._oauth.current_credential(
                user_id=user_id, required_profile="live"
            )
        if (
            row["status"] != "connected"
            or row["validation_state"] != "verified"
            or row["verified_policy_hash"] != LIVE_POLICY_HASH
        ):
            raise DriveOAuthError("reconnect_required", status_code=401)
        if expected_generation is not None and row["connection_generation"] != expected_generation:
            # Reviewed under another Drive connection: refuse before sending.
            raise DriveOAuthError("connection_changed", status_code=409)
        # One method per operation. A new operation is one entry in its table
        # plus its method; these owner, grant and generation checks wrap every
        # entry without change.
        operation = getattr(self, operations[tool_name])

        admission_scope = self._owner_admission_scope(user_id, row)
        async with admission_scope:
            with drive_stage(logger, "provider") as provider_stage:
                payload: dict = await operation(arguments, credential["accessToken"])
        with drive_stage(logger, "connection_recheck") as recheck_stage:
            current = await self._oauth.lifecycle.read(user_id=user_id, connector_id="google_drive")
        if (
            not current
            or current["connection_generation"] != row["connection_generation"]
            or current["status"] != "connected"
            or current["verified_policy_hash"] != LIVE_POLICY_HASH
        ):
            if operations is _WRITE_OPERATIONS:
                # The write was sent under the grant that was current then. Do
                # not call it failed: "reconnect and retry" could repeat it.
                raise DriveWriteError("write_outcome_unknown", outcome_unknown=True)
            raise DriveOAuthError("connection_changed", status_code=409)
        if operations is not _WRITE_OPERATIONS:
            rows, more = _listing_shape(tool_name, payload)
            # One self-contained line per read: the fixed channel and tool name,
            # row and more-pages counts, and each stage's milliseconds. Never a
            # query, title, file ID, owner, token or page cursor.
            logger.info(
                "drive_rest.call channel=%s profile=live tool=%s rows=%d more=%d "
                "credential_ms=%.2f provider_ms=%.2f recheck_ms=%.2f total_ms=%.2f",
                CHANNEL,
                tool_name,
                rows,
                more,
                credential_stage.ms,
                provider_stage.ms,
                recheck_stage.ms,
                credential_stage.ms + provider_stage.ms + recheck_stage.ms,
            )
        return ExternalMcpToolResult(is_error=False, payload=payload, truncated=False)

    async def _read_index_file_content(self, arguments: dict[str, Any], token: str) -> dict:
        return await self._read_file_content(
            arguments, token, strict=True, raw_prefix=self._raw_prefix
        )

    async def _read_file_content(
        self,
        arguments: dict[str, Any],
        token: str,
        *,
        strict: bool = False,
        raw_prefix: bool = False,
    ) -> dict:
        file_id = arguments.get("fileId")
        if not isinstance(file_id, str) or not FILE_ID.fullmatch(file_id):
            raise DriveOAuthError("invalid_argument", status_code=400)
        try:
            metadata = await self.adapter.get_metadata(
                file_id=file_id,
                access_token=token,
                require_app_authorized=False,
                require_genai_eligibility=False,
            )
        except DriveReadError as error:
            if str(error) != "unsupported_format":
                raise
            # A video, image, archive, folder or other file with no text:
            # what it is and where to open it, never its bytes.
            return {
                "textFormattingNotSupported": True,
                "metadataOnly": True,
                "file": await self.adapter.get_file_facts(file_id=file_id, access_token=token),
            }
        if raw_prefix and metadata.mime_type.startswith("application/vnd.google-apps."):
            return {"textFormattingNotSupported": True, "reason": "prefix_unavailable"}
        mime_type, content = await (
            self.adapter.read_live_prefix if raw_prefix else self.adapter.read_live_bytes
        )(
            file_id=file_id,
            mime_type=metadata.mime_type,
            access_token=token,
            **(
                {"max_bytes": LIVE_COLLECTION_CONTENT_LIMIT}
                if not raw_prefix
                and metadata.mime_type
                in {
                    "application/vnd.google-apps.spreadsheet",
                    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                }
                else {}
            ),
        )
        parse_started = time.perf_counter()
        try:
            parsed = await self._parser.parse(
                content=content,
                mime_type=mime_type,
                live=True,
                **({"raw_prefix": True} if raw_prefix else {}),
            )
            text = "\n\n".join(parsed.pages)
        except DriveReadError as error:
            code = str(error)
            logger.info(
                "drive_live_content_read source_bytes=%d parse_ms=%d status=%s",
                len(content),
                round((time.perf_counter() - parse_started) * 1000),
                code if code in PARSE_REASONS else "unavailable",
            )
            if code in PARSE_REASONS:
                return {"textFormattingNotSupported": True, "reason": code}
            if strict:
                raise
            return {"textFormattingNotSupported": True}
        logger.info(
            "drive_live_content_read source_bytes=%d extracted_text_bytes=%d "
            "parse_ms=%d truncated=%d status=extracted",
            len(content),
            len(text.encode("utf-8")),
            round((time.perf_counter() - parse_started) * 1000),
            int(parsed.truncated),
        )
        return {
            "fileContent": text,
            **({"contentTruncated": True} if parsed.truncated else {}),
            **({"extractionMethod": parsed.method} if raw_prefix else {}),
        }

    async def _get_file_metadata(self, arguments: dict[str, Any], token: str) -> dict:
        target = arguments.get("fileId")
        if (
            not {"fileId"} <= set(arguments) <= {"fileId", "resourceKey"}
            or not isinstance(target, str)
            or not FILE_ID.fullmatch(target)
        ):
            raise DriveOAuthError("invalid_argument", status_code=400)
        key = _resource_key_argument(arguments)
        return {
            "file": await self.adapter.get_file_facts(
                file_id=target,
                access_token=token,
                **({"resource_key": key} if key is not None else {}),
            )
        }

    async def _list_recent_files(self, arguments: dict[str, Any], token: str) -> dict:
        page_size, page_token = _page_arguments(arguments)
        page = await self.adapter.list_files(
            access_token=token,
            query="trashed = false",
            page_size=page_size,
            page_token=page_token,
            order_by="recency desc",
        )
        return _project_page(page, _page_files(page))

    async def _search_files(
        self, arguments: dict[str, Any], token: str, *, page_size_limit: int = 25
    ) -> dict:
        page_size, page_token = _page_arguments(arguments, max_page_size=page_size_limit)
        query = arguments.get("query")
        order = arguments.get("orderBy", "modifiedTime desc")
        if (
            query is not None
            and (not isinstance(query, str) or not 1 <= len(query) <= _MAX_QUERY_CHARS)
            or not isinstance(order, str)
            or order not in _SEARCH_ORDERS
        ):
            raise DriveOAuthError("invalid_argument", status_code=400)
        # The raw dialect (the live reader's compiled query) is translated as
        # before; typed filters are compiled here with every value escaped.
        clauses = [rest_query(query)] if query is not None else []
        clauses.extend(structured_query(arguments))
        if not clauses:
            raise DriveOAuthError("invalid_argument", status_code=400)
        q = " and ".join(clauses)
        if query is None:
            q += " and trashed = false"
        # Full-text pages retain Google's relevance order. Sorting a bounded
        # page locally cannot establish the newest files across the corpus.
        full_text = has_full_text_term(q)
        drive_id = arguments.get("driveId")
        if drive_id is not None and (
            not isinstance(drive_id, str) or not FILE_ID.fullmatch(drive_id)
        ):
            raise DriveOAuthError("invalid_argument", status_code=400)
        key = _resource_key_argument(arguments)
        folder = arguments.get("folderId")
        if key is not None and folder is None:
            raise DriveOAuthError("invalid_argument", status_code=400)
        page = await self.adapter.list_files(
            access_token=token,
            query=q,
            page_size=page_size,
            page_token=page_token,
            order_by=None if full_text else order,
            **({"owner_search_page": True} if page_size > FILE_LIST_PAGE_SIZE_MAX else {}),
            **({"drive_id": drive_id} if drive_id is not None else {}),
            **({"resource_keys": {folder: key}} if key is not None else {}),
        )
        return _project_page(page, _page_files(page, max_files=page_size))

    async def _owner_search_files(self, arguments: dict[str, Any], token: str) -> dict:
        return await self._search_files(
            arguments, token, page_size_limit=OWNER_SEARCH_PAGE_SIZE_MAX
        )

    async def _owner_changes_start_token(self, arguments: dict[str, Any], token: str) -> dict:
        """The change cursor an owner name index captures before it lists.

        Edits made while the listing walks Drive replay from this cursor. Only
        the owner-search table admits it; agent reads cannot reach it.
        """
        if arguments:
            raise DriveOAuthError("invalid_argument", status_code=400)
        return {"startPageToken": await self.adapter.collection_start_token(access_token=token)}

    async def _owner_list_changes(self, arguments: dict[str, Any], token: str) -> dict:
        """One changes page whose files have exactly the owner-search row shape."""
        page_token = arguments.get("pageToken")
        page_size = arguments.get("pageSize", 200)
        if (
            not {"pageToken"} <= set(arguments) <= {"pageToken", "pageSize"}
            or not isinstance(page_token, str)
            or not 1 <= len(page_token) <= 2048
            or type(page_size) is not int
            or page_size not in (200, 25)
        ):
            raise DriveOAuthError("invalid_argument", status_code=400)
        page = await self.adapter.index_changes(
            access_token=token, page_token=page_token, page_size=page_size
        )
        changes = page.get("changes", [])
        next_token, start_token = page.get("nextPageToken"), page.get("newStartPageToken")
        if (
            not isinstance(changes, list)
            or len(changes) > page_size
            or any(not isinstance(change, dict) for change in changes)
            or any(
                value is not None and (not isinstance(value, str) or not 1 <= len(value) <= 2048)
                for value in (next_token, start_token)
            )
            # Exactly one cursor: more pages, or the next start after the last.
            or (next_token is None) == (start_token is None)
        ):
            raise DriveReadError("provider_response_invalid")
        files = []
        for change in changes:
            kind, current = change.get("changeType", "file"), change.get("file")
            identity = change.get("fileId")
            if (
                kind not in {"file", "drive"}
                or type(change.get("removed", False)) is not bool
                or kind == "file"
                and (not isinstance(identity, str) or not FILE_ID.fullmatch(identity))
                or current is not None
                and (not isinstance(current, dict) or current.get("id") != identity)
            ):
                raise DriveReadError("provider_response_invalid")
            if current is not None:
                files.append(current)
        projected = iter(_project_page({"files": files}, files)["files"] if files else [])
        return {
            "changes": [
                {
                    "changeType": change.get("changeType", "file"),
                    **({"fileId": change["fileId"]} if "fileId" in change else {}),
                    "removed": change.get("removed", False),
                    "trashed": isinstance(change.get("file"), dict)
                    and change["file"].get("trashed") is True,
                    **({"file": next(projected)} if change.get("file") is not None else {}),
                }
                for change in changes
            ],
            "nextPageToken": next_token,
            "newStartPageToken": start_token,
        }

    async def _list_shared_drives(self, arguments: dict[str, Any], token: str) -> dict:
        _only(arguments, {"pageSize", "pageToken"})
        page_size, page_token = _page_arguments(arguments)
        page = await self.adapter.list_drives(
            access_token=token, page_size=page_size, page_token=page_token
        )
        drives = page.get("drives", [])
        next_token = page.get("nextPageToken")
        if (
            not isinstance(drives, list)
            or len(drives) > page_size
            or next_token is not None
            and (not isinstance(next_token, str) or len(next_token) > 1024)
            or any(
                not isinstance(item, dict)
                or not isinstance(item.get("id"), str)
                or not FILE_ID.fullmatch(item["id"])
                or not isinstance(item.get("name"), str)
                or not 1 <= len(item["name"]) <= 1024
                for item in drives
            )
        ):
            raise DriveReadError("provider_response_invalid")
        return {
            "drives": [{"id": item["id"], "name": item["name"]} for item in drives],
            "nextPageToken": next_token,
        }

    async def _private_destination(self, folder: object, token: str) -> str:
        """A folder only the owner can see. Filing into any other folder shares the file.

        Sharing is a reviewed write, so a direct create, copy or move may not
        change who can see a file by choosing where it goes.
        """
        target = file_id(folder)
        facts = await self.writer.facts(target=target, access_token=token)
        if not facts.private_folder:
            raise DriveWriteError("destination_shared")
        return target

    async def _create_file(self, arguments: dict[str, Any], token: str) -> dict:
        _only(arguments, {"name", "kind", "content", "contentFormat", "folderId"})
        kind = arguments.get("kind")
        content = arguments.get("content", "")
        content_format = arguments.get(
            "contentFormat", "csv" if kind == "spreadsheet" else "markdown"
        )
        if kind not in {"document", "spreadsheet", "folder"} or (kind == "folder" and content):
            raise DriveWriteError("invalid_argument")
        folder = arguments.get("folderId")
        parent = await self._private_destination(folder, token) if folder is not None else None
        created = await self.writer.create(
            access_token=token,
            name=file_name(arguments.get("name")),
            kind=kind,
            parent=parent,
            content=bounded_text(content, limit=MAX_CONTENT_BYTES, allow_empty=True),
            content_format=content_format,
        )
        return {"file": created}

    async def _copy_file(self, arguments: dict[str, Any], token: str) -> dict:
        _only(arguments, {"fileId", "name", "folderId"})
        folder = arguments.get("folderId")
        name = arguments.get("name")
        return {
            "file": await self.writer.copy(
                access_token=token,
                source=file_id(arguments.get("fileId")),
                name=file_name(name) if name is not None else None,
                parent=await self._private_destination(folder, token)
                if folder is not None
                else None,
            )
        }

    async def _move_file(self, arguments: dict[str, Any], token: str) -> dict:
        """Move into a private folder, rename, or both, in one update."""
        _only(arguments, {"fileId", "folderId", "name"})
        target = file_id(arguments.get("fileId"))
        folder, name = arguments.get("folderId"), arguments.get("name")
        if folder is None and name is None:
            raise DriveWriteError("invalid_argument")
        destination, current = None, ()
        if folder is not None:
            destination = await self._private_destination(folder, token)
            current = (await self.writer.facts(target=target, access_token=token)).parents
        return {
            "file": await self.writer.update(
                access_token=token,
                target=target,
                name=file_name(name) if name is not None else None,
                add_parent=destination,
                remove_parents=tuple(item for item in current if item != destination),
            )
        }

    async def _add_comment(self, arguments: dict[str, Any], token: str) -> dict:
        _only(arguments, {"fileId", "text"})
        return {
            "comment": await self.writer.comment(
                access_token=token,
                target=file_id(arguments.get("fileId")),
                text=bounded_text(arguments.get("text"), limit=MAX_COMMENT_CHARS),
            )
        }

    async def _share_file(self, arguments: dict[str, Any], token: str) -> dict:
        # Reached only from the reviewed-proposal executor (write_tool's caller).
        _only(arguments, {"fileId", "email", "role", "notify", "message"})
        return {
            "shared": await self.writer.share(
                access_token=token,
                target=file_id(arguments.get("fileId")),
                email=arguments.get("email"),
                role=arguments.get("role"),
                notify=arguments.get("notify", True),
                message=arguments.get("message", ""),
            )
        }

    async def _trash_file(self, arguments: dict[str, Any], token: str) -> dict:
        # Reached only from the reviewed-proposal executor (write_tool's caller).
        _only(arguments, {"fileId"})
        return {
            "file": await self.writer.update(
                access_token=token, target=file_id(arguments.get("fileId")), trash=True
            )
        }


def _only(arguments: dict[str, Any], allowed: set[str]) -> None:
    if not set(arguments) <= allowed:
        raise DriveWriteError("invalid_argument")


# REST_TOOLS derives from this tool-to-method authority, keeping admission and dispatch aligned.
_OPERATIONS = {
    "list_shared_drives": "_list_shared_drives",
    "search_files": "_search_files",
    "list_recent_files": "_list_recent_files",
    "read_file_content": "_read_file_content",
    "get_file_metadata": "_get_file_metadata",
}
_OWNER_SEARCH_OPERATIONS = {
    "search_files": "_owner_search_files",
    "list_shared_drives": "_list_shared_drives",
    # Owner name index (drive_owner_metadata_index): metadata deltas only.
    "changes_start_token": "_owner_changes_start_token",
    "list_changes": "_owner_list_changes",
}
_GROUP_INDEX_OPERATIONS = {
    "search_files": "_owner_search_files",
    "get_file_metadata": "_get_file_metadata",
    "read_file_content": "_read_index_file_content",
    "changes_start_token": "_owner_changes_start_token",
    "list_changes": "_owner_list_changes",
}
REST_TOOLS = frozenset(_OPERATIONS)
# Owner writes. Create, copy, move/rename and comment run when the owner's agent
# calls them; share and trash run only after the owner reviews the exact call.
_WRITE_OPERATIONS = {
    "create_file": "_create_file",
    "copy_file": "_copy_file",
    "move_file": "_move_file",
    "add_comment": "_add_comment",
    "share_file": "_share_file",
    "trash_file": "_trash_file",
}
REVIEWED_WRITE_TOOLS = frozenset({"share_file", "trash_file"})
DIRECT_WRITE_TOOLS = frozenset(_WRITE_OPERATIONS) - REVIEWED_WRITE_TOOLS
_MAX_WRITE_ARGUMENT_BYTES = MAX_CONTENT_BYTES + 8_192


def _page_arguments(
    arguments: dict[str, Any], *, max_page_size: int = 25
) -> tuple[int, str | None]:
    page_size = arguments.get("pageSize", 8)
    page_token = arguments.get("pageToken")
    if (
        not isinstance(page_size, int)
        or isinstance(page_size, bool)
        or not 1 <= page_size <= max_page_size
        or page_token is not None
        and (not isinstance(page_token, str) or len(page_token) > 1024)
    ):
        raise DriveOAuthError("invalid_argument", status_code=400)
    return page_size, page_token


def _resource_key_argument(arguments: dict[str, Any]) -> str | None:
    value = arguments.get("resourceKey")
    if "resourceKey" in arguments and (
        not isinstance(value, str) or not RESOURCE_KEY.fullmatch(value)
    ):
        raise DriveOAuthError("invalid_argument", status_code=400)
    return value


# The payload key that holds the rows of each listing tool; every other tool
# returns one file or one text and reports -1 rows.
_LISTING_ROWS = {
    "search_files": "files",
    "list_recent_files": "files",
    "list_changes": "changes",
    "list_shared_drives": "drives",
}


def _listing_shape(tool_name: str, payload: dict[str, Any]) -> tuple[int, int]:
    """Row count and more-pages flag of a listing page; (-1, -1) for any other tool."""
    rows = payload.get(_LISTING_ROWS.get(tool_name, ""))
    if not isinstance(rows, list):
        return -1, -1
    return len(rows), int(bool(payload.get("nextPageToken")))


def _page_files(page: dict[str, Any], *, max_files: int = 25) -> list[Any]:
    files = page.get("files", [])
    if (
        not isinstance(files, list)
        or len(files) > max_files
        or any(not isinstance(item, dict) for item in files)
    ):
        raise DriveReadError("provider_response_invalid")
    return files


def _project_page(page: dict[str, Any], files: list[Any]) -> dict:
    # Keep the shared MCP projection's 25-row bound unchanged. Validate each
    # REST chunk through that projection, then join the bounded scanner page;
    # its token and incompleteSearch flag remain the provider's exact values.
    chunks = [files[index : index + 25] for index in range(0, len(files), 25)] or [[]]
    projected_chunks = [
        _search_metadata(
            {
                "files": [_as_mcp_file(item) for item in chunk],
                "nextPageToken": page.get("nextPageToken") if index == len(chunks) - 1 else None,
                "incompleteSearch": page.get("incompleteSearch", False),
            }
        )
        for index, chunk in enumerate(chunks)
    ]
    projected: dict = {
        "files": [item for chunk in projected_chunks for item in chunk["files"]],
        "nextPageToken": projected_chunks[-1]["nextPageToken"],
        "overLimit": any(chunk["overLimit"] for chunk in projected_chunks),
        "incompleteSearch": projected_chunks[-1]["incompleteSearch"],
    }
    # The shared MCP metadata filter intentionally keeps only its historical
    # scalar fields. This REST-only sharing search also needs the owner-specific
    # canShare fact; validate and reattach exactly that fact after filtering.
    for item, destination in zip(files, projected["files"], strict=True):
        destination.update(_provider_search_evidence(item))
        capabilities = item.get("capabilities")
        if capabilities is not None:
            if not isinstance(capabilities, dict) or (
                capabilities.get("canShare") is not None
                and type(capabilities["canShare"]) is not bool
            ):
                raise DriveReadError("provider_response_invalid")
            if "canShare" in capabilities:
                destination["capabilities"] = {"canShare": capabilities["canShare"]}
        encryption = item.get("clientEncryptionDetails")
        if encryption is not None:
            if not isinstance(encryption, dict) or not isinstance(
                encryption.get("encryptionState"), str
            ):
                raise DriveReadError("provider_response_invalid")
            destination["clientEncryptionDetails"] = {
                "encryptionState": encryption["encryptionState"]
            }
    return projected
