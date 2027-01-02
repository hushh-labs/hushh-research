"""Postgres-backed ADK sessions with no plaintext state or event payloads.

Each session document is sealed with its owner's chat key (``chat_key.ChatCipher``),
never with a platform key. A row sealed before that cutover is treated as absent:
it is not listed, not opened, and not overwritten at runtime.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import re
import threading
import time
import uuid
from collections import OrderedDict
from collections.abc import AsyncIterator, Awaitable, Callable, Collection, Iterator
from contextlib import asynccontextmanager, contextmanager
from datetime import datetime, timezone
from typing import TYPE_CHECKING, Any

from google.adk.events import Event
from google.adk.sessions import BaseSessionService, Session
from google.adk.sessions.base_session_service import (
    GetSessionConfig,
    ListSessionsResponse,
)
from google.adk.sessions.state import State
from pydantic import BaseModel
from pydantic_core import PydanticSerializationError

from db.connection import _is_connection_unavailable_error, get_pool
from db.db_client import get_db
from db.query_telemetry import record_query
from hushh_mcp.one_adk.adk_session_repository import (
    AdkSessionRepository,
    CompletedReplyUsage,
    PostgresAdkSessionRepository,
    SessionRecordResult,
)
from hushh_mcp.one_adk.conversation_identity import (
    MAIN_CHAT,
    canonical_main_chat_id,
    main_chat_role,
)
from hushh_mcp.one_adk.conversation_titles import GENERATED_TITLE, TITLE_ATTEMPTS
from hushh_mcp.one_adk.drive_result_privacy import redact_drive_session_json
from hushh_mcp.one_adk.encrypted_checkpoint_store import (
    EncryptedSessionCheckpointStore as EncryptedSessionCheckpointStore,
)
from hushh_mcp.one_adk.encrypted_checkpoint_store import (
    session_payload_aad as session_payload_aad,
)
from hushh_mcp.one_adk.external_read_projection import durable_external_read_projection
from hushh_mcp.one_adk.message_reactions import without_message_reactions
from hushh_mcp.one_adk.queued_input import current_run, registry
from hushh_mcp.one_adk.turn_completion import successful_answer_completion
from hushh_mcp.runtime_settings import pod_mode
from hushh_mcp.services.chat_key import (
    CHAT_CIPHERTEXT_LIKE,
    ChatCipher,
    ChatKeyMismatchError,
)

if TYPE_CHECKING:
    from hushh_mcp.one_adk.chat_exchange_removal import RemovedMessages

logger = logging.getLogger(__name__)
_SERIALIZER_BUILD_LOCK = threading.Lock()
_NAMED_PARAMETER = re.compile(r"(?<!:):([A-Za-z_][A-Za-z0-9_]*)")
_DEFAULT_GET_DB = get_db

# Sessions already reported for stale sealed ``temp:`` values, by (app, user,
# session). Reads never reseal a row, so a legacy row is decoded again by every
# conversation-list poll until its next turn; measured 2026-09-28: 277 lines,
# about 14 per turn, all from those polls. Process memory only, bounded.
_REPORTED_STALE_TEMP_STATE: OrderedDict[tuple[str, str, str], None] = OrderedDict()
_REPORTED_STALE_TEMP_STATE_LIMIT = 4096
_REPORTED_STALE_TEMP_STATE_LOCK = threading.Lock()


# The request ``runId`` a native message turn stamps on its events (see
# ``native_turn_run_config``). After a pod restart the app resends the same
# request once; this is how the replacement pod knows the message is saved.
CLIENT_RUN_ID_KEY = "runId"


def _client_run_id(event: Event) -> str | None:
    """The request ``runId`` of a saved owner message, if it has one.

    Joined (queued) input carries its own ``clientMessageId`` and ``kind`` and
    is never matched here.
    """
    metadata = event.custom_metadata
    if event.author != "user" or event.content is None or not isinstance(metadata, dict):
        return None
    if metadata.get("kind") is not None:
        return None
    run_id = metadata.get(CLIENT_RUN_ID_KEY)
    return run_id if isinstance(run_id, str) and run_id else None


def _reuse_saved_user_message(events: list[Event], event: Event) -> None:
    """Keep the first saved copy of a resent owner message.

    The resent event still applies its turn state (``temp:`` values the run
    needs), so only its content is dropped: the model reads the saved message,
    and history shows it once. A content-free user event is not rendered.
    """
    run_id = _client_run_id(event)
    if run_id is None:
        return
    if any(_client_run_id(saved) == run_id for saved in events):
        event.content = None


def _first_stale_temp_report(key: tuple[str, str, str]) -> bool:
    """True the first time this process drops stale ``temp:`` values from ``key``'s row."""
    with _REPORTED_STALE_TEMP_STATE_LOCK:
        if key in _REPORTED_STALE_TEMP_STATE:
            _REPORTED_STALE_TEMP_STATE.move_to_end(key)
            return False
        _REPORTED_STALE_TEMP_STATE[key] = None
        if len(_REPORTED_STALE_TEMP_STATE) > _REPORTED_STALE_TEMP_STATE_LIMIT:
            _REPORTED_STALE_TEMP_STATE.popitem(last=False)
        return True


# Event fields that only identify or place an event. An event with nothing beyond
# these (and no actions) changes nothing that is stored.
_EVENT_IDENTITY_FIELDS = frozenset(
    {"id", "timestamp", "invocation_id", "author", "branch", "node_info", "actions"}
)


def _only_invocation_state(event: Event) -> bool:
    """True when the event's whole state change is ``temp:`` values (never stored)."""
    delta = event.actions.state_delta if event.actions else None
    if not delta:
        return False
    return all(str(key).startswith(State.TEMP_PREFIX) for key in delta)


def _carries_nothing_durable(event: Event) -> bool:
    """True for an event with no content, no stored state change and no other action.

    Call after ADK has trimmed ``temp:`` keys from the event's state delta.
    Anything unknown counts as durable, so new ADK fields are always saved.
    """
    if event.partial or event.content is not None:
        return False
    if _set_fields(event.actions.model_dump(exclude_defaults=True)):
        return False
    extra = _set_fields(event.model_dump(exclude_defaults=True)) - _EVENT_IDENTITY_FIELDS
    if extra == {"custom_metadata"} and _only_run_id_stamp(event.custom_metadata):
        # A pod turn's run settings stamp ``runId`` on every event of the run
        # (native_turn_run_config); the saved user message already holds it.
        # Live Dev 2026-12-21: this stamp alone kept the empty save in place.
        return True
    return not extra


def _without_state(event: Event) -> Event:
    """``event`` as ADK leaves it once its state delta is trimmed."""
    actions = event.actions.model_copy(update={"state_delta": {}})
    return event.model_copy(update={"actions": actions})


def _only_run_id_stamp(metadata: dict[str, Any] | None) -> bool:
    """True when event metadata is only the per-run ``runId`` stamp."""
    if not metadata:
        return False
    return set(metadata) == {CLIENT_RUN_ID_KEY}


def _set_fields(dumped: dict[str, Any]) -> set[str]:
    """Field names holding a value; ``None`` and empty collections hold nothing."""
    return {
        name
        for name, value in dumped.items()
        if value is not None and not (isinstance(value, (dict, list, set, tuple)) and not value)
    }


def _invocation_state(state: dict[str, Any]) -> dict[str, Any]:
    """The ``temp:`` values of the running invocation.

    ADK's contract is that ``temp:`` state lives for one invocation and is never
    persisted; every stock session service strips it. This store seals the whole
    Session document, so it has to drop these keys itself. Measured 2026-09-28
    (run 598321cd): a sealed ``temp:hussh:consent_continuation`` made every later
    turn in the chat re-render another person's shared block and skip the
    revoke check, so One answered from it after the owner stopped sharing.
    """
    return {
        key: value
        for key, value in state.items()
        if isinstance(key, str) and key.startswith(State.TEMP_PREFIX)
    }


def _without_invocation_state(session: Session) -> Session:
    """A copy of ``session`` for sealing, without any ``temp:`` value."""
    if not _invocation_state(session.state):
        return session
    durable = {
        key: value
        for key, value in session.state.items()
        if not (isinstance(key, str) and key.startswith(State.TEMP_PREFIX))
    }
    return session.model_copy(update={"state": durable})


def _prepare_deferred_model_serializers(value: Any) -> None:
    """Build schemas for SDK models carried through ADK's Any-typed fields.

    GenAI uses deferred Pydantic schemas. Models created with model_construct
    can still have a placeholder serializer; Pydantic's Any serializer does
    not initialize it when dumping an enclosing Session. Prepare the schemas
    without converting the objects or changing their serialization rules.
    """
    pending = [value]
    seen: set[int] = set()
    while pending:
        item = pending.pop()
        if not isinstance(item, (BaseModel, dict, list, tuple, set, frozenset)):
            continue
        if id(item) in seen:
            continue
        seen.add(id(item))
        if isinstance(item, BaseModel):
            model_type = type(item)
            if not model_type.__pydantic_complete__:
                # Pydantic rebuild mutates class schema state. Serialize our
                # repairs and recheck rather than forcing a shared-class rebuild.
                with _SERIALIZER_BUILD_LOCK:
                    if not model_type.__pydantic_complete__:
                        model_type.model_rebuild()
            pending.extend(item.__dict__.values())
            if item.__pydantic_extra__:
                pending.extend(item.__pydantic_extra__.values())
        elif isinstance(item, dict):
            pending.extend(item.values())
        else:
            pending.extend(item)


_TITLE = "hussh:thread_title"
_RENAME = "hussh:rename_receipt"


class ConversationList(ListSessionsResponse):
    """The newest conversations, with how many the owner has in all."""

    total_count: int


class ConversationTitleConflict(RuntimeError):
    """The current title or secondary chat identity could not be verified."""


def title_revision(session: Session) -> str | None:
    receipt = session.state.get(_RENAME)
    if (
        not isinstance(receipt, dict)
        or main_chat_role(session) is not False
        or not isinstance(receipt.get("title"), str)
        or receipt.get("title") != session.state.get(_TITLE)
        or "previous" not in receipt
        or (receipt["previous"] is not None and not isinstance(receipt["previous"], str))
    ):
        return None
    revision = receipt.get("revision")
    if not isinstance(revision, str):
        return None
    try:
        return str(uuid.UUID(revision))
    except ValueError:
        return None


def prior_title_state(session: Session) -> dict:
    """Resolve previous title from the verified write, never an earlier read."""
    if title_revision(session) is None:
        raise ConversationTitleConflict()
    state = dict(session.state)
    previous = state.pop(_RENAME)["previous"]
    if previous is None:
        state.pop(_TITLE, None)
    else:
        state[_TITLE] = previous
    return state


def _unchanged_title_result(session: Session) -> Session:
    # An earlier Undo still belongs to history, never to this no-op response.
    state = dict(session.state)
    state.pop(_RENAME, None)
    return session.model_copy(update={"state": state})


def _change_title(session: Session, title: str | None, undo_revision: str | None) -> bool:
    """Store a single reversible manual change. Restoring absence preserves automatic titles."""
    if main_chat_role(session) is not False:
        raise ConversationTitleConflict()
    if undo_revision is not None:
        if title is not None or title_revision(session) != undo_revision:
            raise ConversationTitleConflict()
        session.state = prior_title_state(session)
    else:
        clean = (title or "").strip()
        if not clean or len(clean) > 160 or not clean.isprintable():
            raise ConversationTitleConflict()
        previous = session.state.get(_TITLE)
        if previous == clean:
            return False
        session.state[_RENAME] = {
            "revision": str(uuid.uuid4()),
            "previous": previous,
            "title": clean,
        }
        session.state[_TITLE] = clean
    if attempt := session.state.get(TITLE_ATTEMPTS):
        session.state[TITLE_ATTEMPTS] = {**attempt, "active": None}
    session.last_update_time = time.time()
    return True


class _TurnRead:
    """One message turn's verified read of its own conversation, before it writes.

    A private chat turn reads its conversation up to three times before the model
    runs (memory preparation, the existence check, ADK's runner). Measured on Dev
    2026-12-18: 3 reads (690 ms) and, for a new chat, a separate create (about
    520 ms) before the user message was saved. The first read is kept here and
    served as a deep copy to later readers of the same conversation, and a new
    conversation is created by the user message's own write.

    Every write of this conversation ends reuse first, so a CAS retry and any
    read after the message is saved go to storage. Anything another writer
    committed meanwhile changes the revision, so the message's CAS write fails
    and rebases onto the fresh snapshot exactly as it did before.
    """

    __slots__ = ("key", "loaded", "open", "session")

    def __init__(self, key: tuple[str, str, str]) -> None:
        self.key = key
        self.loaded = False
        self.open = True
        self.session: Session | None = None


def _turn_copy(session: Session) -> Session:
    """An independent copy that keeps this store's snapshot-private markers."""
    copy = session.model_copy(deep=True)
    for name in ("_hushh_revision", "_hushh_unsaved", "_verified_chat_main"):
        value = getattr(session, name, None)
        if value is not None:
            object.__setattr__(copy, name, value)
    object.__setattr__(copy, "_hushh_partial_history", False)
    return copy


class EncryptedAdkSessionUnavailableError(RuntimeError):
    """Stable value-free failure for the public AG-UI boundary."""


class LegacyAdkSessionError(EncryptedAdkSessionUnavailableError):
    """The id belongs to a conversation sealed before person-key chat history."""


class EncryptedAdkSessionService(BaseSessionService):
    """Persist one encrypted Session document with optimistic concurrency."""

    def __init__(
        self,
        cipher: ChatCipher | None = None,
        *,
        repository: AdkSessionRepository | None = None,
        referral_usage_app_name: str | None = None,
    ) -> None:
        if repository is None and pod_mode():
            raise RuntimeError("Private sessions require the injected owner repository.")
        self._cipher = cipher or ChatCipher()
        self._main_chat_request: tuple[str, str] | None = None
        self._main_chat_aliases: dict[tuple[str, str, str], str] = {}
        self._turn_read: _TurnRead | None = None
        # One message turn saves its owner message while the model starts (``saving_beside_model``).
        self._save_beside_model = False
        self._saving: asyncio.Task[None] | None = None
        # An explicit runtime may supply its repository. Shared defaults retain the
        # existing SQL adapter and value-free database error boundary.
        self._shared_reply_replace: Callable[..., Awaitable[SessionRecordResult]] | None = None
        self._referral_usage_app_name = referral_usage_app_name
        if repository is None:
            shared = PostgresAdkSessionRepository(lambda sql, params: self._execute(sql, params))
            self._repository: AdkSessionRepository = shared
            if referral_usage_app_name:
                self._shared_reply_replace = shared.replace
        else:
            self._repository = repository

    def _completed_reply_usage(self, session: Session, event: Event) -> CompletedReplyUsage | None:
        if (
            self._shared_reply_replace is None
            or session.app_name != self._referral_usage_app_name
            or not (event.id and event.invocation_id)
            or not successful_answer_completion(event, session.events)
            or not any(
                prior.author == "user"
                and prior.invocation_id == event.invocation_id
                and prior.timestamp <= event.timestamp
                for prior in reversed(session.events)
            )
        ):
            return None
        run = current_run()
        if (
            run is not None
            and run.owner_id == session.user_id
            and run.conversation_id == session.id
            and registry.stop_requested(run.owner_id, run.conversation_id, run.run_id)
        ):
            return None
        return CompletedReplyUsage(
            event_id=event.id,
            invocation_id=event.invocation_id,
            occurred_at=datetime.fromtimestamp(event.timestamp, timezone.utc),
        )

    @staticmethod
    def _set_revision(session: Session, revision: int) -> None:
        # The revision belongs to this snapshot, not the session identity. A
        # service-wide cache lets a stale snapshot reuse another writer's new
        # revision and silently replace its events. Pydantic excludes private
        # attributes from the encrypted session document.
        object.__setattr__(session, "_hushh_revision", revision)

    @staticmethod
    def _revision(session: Session) -> int:
        revision = getattr(session, "_hushh_revision", None)
        if not isinstance(revision, int):
            raise RuntimeError("Encrypted ADK session was not loaded from storage.")
        return revision

    async def _execute(self, sql: str, params: dict[str, Any]):
        try:
            # A few focused unit tests replace the legacy executor with a
            # deterministic in-memory table. Production always stays on the
            # asyncpg branch; retaining this seam avoids a second fake SQL
            # implementation in those security tests.
            if get_db is not _DEFAULT_GET_DB:
                return await asyncio.to_thread(get_db().execute_raw, sql, params)
            names: list[str] = []

            def positional(match: re.Match[str]) -> str:
                names.append(match.group(1))
                return f"${len(names)}"

            query = _NAMED_PARAMETER.sub(positional, sql)
            values = [params[name] for name in names]
            pool = await get_pool()
            signature = (
                "one_adk_session."
                + hashlib.sha256(" ".join(query.split()).encode()).hexdigest()[:12]
            )
            rows = None
            for attempt in range(2):
                wait_started = time.perf_counter()
                pool_wait_ms = 0.0
                sql_started: float | None = None
                try:
                    async with pool.acquire() as connection:
                        pool_wait_ms = (time.perf_counter() - wait_started) * 1000
                        sql_started = time.perf_counter()
                        rows = await connection.fetch(query, *values)
                    break
                except Exception as exc:
                    if attempt == 1 or not _is_connection_unavailable_error(exc):
                        raise
                    logger.warning(
                        "Transient encrypted-session database connection error; retrying once "
                        "error_type=%s",
                        type(exc).__name__,
                    )
                finally:
                    now = time.perf_counter()
                    if sql_started is None:
                        pool_wait_ms = (now - wait_started) * 1000
                        sql_duration_ms = 0.0
                    else:
                        sql_duration_ms = (now - sql_started) * 1000
                    record_query(
                        signature,
                        sql_duration_ms=sql_duration_ms,
                        pool_wait_ms=pool_wait_ms,
                    )
            if rows is None:  # pragma: no cover - both attempts always return or raise
                raise RuntimeError("Encrypted session query did not complete")
            return type(
                "EncryptedSessionQueryResult",
                (),
                {"data": [dict(row) for row in rows]},
            )()
        except Exception as exc:
            # Database diagnostics can contain the SQL statement and every
            # bound value. AG-UI serializes exception messages into run errors,
            # so only stable metadata may cross this boundary.
            logger.error(
                "one_adk_session.storage_failed code=database.execution.error operation=asyncpg type=%s",
                type(exc).__name__,
            )
            raise EncryptedAdkSessionUnavailableError(
                "Conversation storage is temporarily unavailable."
            ) from None

    @staticmethod
    def _record_phase(phase: str, started_at: float) -> None:
        from hushh_mcp.one_adk.agui_turn_timing import record_session_phase

        record_session_phase(phase, (time.perf_counter() - started_at) * 1000)

    def _decode_timed(
        self, row: dict[str, Any], *, app_name: str, user_id: str, session_id: str
    ) -> Session:
        started_at = time.perf_counter()
        try:
            return self._decode(row, app_name=app_name, user_id=user_id, session_id=session_id)
        finally:
            self._record_phase("decrypt", started_at)

    def _seal_session(self, projected: Session) -> dict[str, str]:
        try:
            plain = projected.model_dump_json(by_alias=True)
        except PydanticSerializationError as exc:
            if "MockValSer" not in str(exc):
                raise
            # One bounded repair for deferred SDK serializers. Healthy sessions
            # pay no traversal/rebuild cost; unrelated serialization errors remain
            # failures rather than silently dropping or stringifying information.
            _prepare_deferred_model_serializers(projected)
            plain = projected.model_dump_json(by_alias=True)
        payload = self._cipher.seal(
            redact_drive_session_json(plain),
            owner_id=projected.user_id,
            aad=session_payload_aad(projected.app_name, projected.id),
        )
        return {
            "ciphertext": payload.ciphertext,
            "iv": payload.iv,
            "tag": payload.tag,
            "algorithm": payload.algorithm,
        }

    @staticmethod
    def _compact_historical_events(
        projected: Session, *, keep_recent_invocations: int = 4
    ) -> Session:
        """Pass 1: strip reasoning thoughts & huge tool responses on older turns."""
        events = list(projected.events or [])
        if len(events) <= 2:
            return projected
        inv_order: list[str] = []
        seen_inv: set[str] = set()
        for ev in events:
            inv_id = str(getattr(ev, "invocation_id", None) or getattr(ev, "id", None) or "")
            if inv_id not in seen_inv:
                seen_inv.add(inv_id)
                inv_order.append(inv_id)
        protected_invs = (
            set(inv_order[-keep_recent_invocations:]) if keep_recent_invocations > 0 else set()
        )
        compacted: list[Event] = []
        changed = False
        for ev in events:
            inv_id = str(getattr(ev, "invocation_id", None) or getattr(ev, "id", None) or "")
            content = getattr(ev, "content", None)
            parts = list(getattr(content, "parts", None) or []) if content is not None else []
            if inv_id in protected_invs or content is None or not parts:
                compacted.append(ev)
                continue
            new_parts = []
            ev_changed = False
            for part in parts:
                if getattr(part, "thought", False):
                    ev_changed = True
                    continue
                fr = getattr(part, "function_response", None)
                if fr is not None and isinstance(getattr(fr, "response", None), dict):
                    raw_len = len(json.dumps(fr.response, default=str))
                    if raw_len > 1024:
                        stub: dict[str, Any] = {
                            "compacted_for_storage": True,
                            "original_bytes": raw_len,
                        }
                        for k in ("status", "code", "action_id", "ok", "error"):
                            if k in fr.response:
                                stub[k] = fr.response[k]
                        new_parts.append(
                            part.model_copy(
                                update={
                                    "function_response": fr.model_copy(update={"response": stub})
                                }
                            )
                        )
                        ev_changed = True
                        continue
                new_parts.append(part)
            if ev_changed:
                changed = True
                if not new_parts:
                    continue
                compacted.append(
                    ev.model_copy(
                        update={"content": content.model_copy(update={"parts": new_parts})}
                    )
                )
            else:
                compacted.append(ev)
        if not changed:
            return projected
        return projected.model_copy(update={"events": compacted})

    @staticmethod
    def _drop_oldest_invocation(
        projected: Session, *, covered: frozenset[str] = frozenset()
    ) -> tuple[Session, int]:
        """Pass 2: silently drop the oldest completed invocation while keeping the latest intact.

        The last turn a rolling summary covers is never dropped: it is where the
        summary is anchored, and without it everything the summary holds is lost.
        """
        events = list(projected.events or [])
        if len(events) <= 1:
            return projected, 0
        inv_groups: list[tuple[str, list[Event]]] = []
        by_inv: dict[str, list[Event]] = {}
        for idx, ev in enumerate(events):
            inv_id = getattr(ev, "invocation_id", None) or f"ev:{idx}"
            if inv_id not in by_inv:
                by_inv[inv_id] = []
                inv_groups.append((inv_id, by_inv[inv_id]))
            by_inv[inv_id].append(ev)
        if len(inv_groups) <= 1:
            return projected, 0

        # Track unresolved function calls so pending MCP/LRO pairs are never split.
        answered_ids: set[str] = set()
        for ev in events:
            content = getattr(ev, "content", None)
            for part in (getattr(content, "parts", None) or []) if content is not None else []:
                fr = getattr(part, "function_response", None)
                if fr is not None and getattr(fr, "id", None):
                    answered_ids.add(str(fr.id))

        anchors = [idx for idx, (inv_id, _) in enumerate(inv_groups) if inv_id in covered]
        drop_idx: int | None = None
        for idx in range(len(inv_groups) - 1):
            if anchors == [idx]:
                continue
            _, group_events = inv_groups[idx]
            has_pending_call = False
            for ev in group_events:
                content = getattr(ev, "content", None)
                for part in (getattr(content, "parts", None) or []) if content is not None else []:
                    fc = getattr(part, "function_call", None)
                    fc_id = getattr(fc, "id", None) if fc is not None else None
                    if fc_id and str(fc_id) not in answered_ids:
                        has_pending_call = True
                        break
                if has_pending_call:
                    break
            if not has_pending_call:
                drop_idx = idx
                break
        if drop_idx is None:
            drop_idx = 0

        dropped_count = len(inv_groups[drop_idx][1])
        remaining = [ev for i, (_, grp) in enumerate(inv_groups) if i != drop_idx for ev in grp]
        next_state = dict(projected.state or {})
        prev_dropped = int(next_state.get("hussh:compacted_prefix_events") or 0)
        next_state["hussh:compacted_prefix_events"] = prev_dropped + dropped_count
        return projected.model_copy(
            update={"events": remaining, "state": next_state}
        ), dropped_count

    def _encode(self, session: Session) -> dict[str, str]:
        projected = _without_invocation_state(
            without_message_reactions(durable_external_read_projection(session))
        )
        encoded = self._seal_session(projected)
        max_bytes = getattr(self._repository, "max_sealed_bytes", None)
        if not isinstance(max_bytes, int) or max_bytes <= 0:
            return encoded
        sealed_len = len(json.dumps(encoded).encode())
        if sealed_len <= max_bytes:
            return encoded

        from hushh_mcp.one_adk.chat_memory import CHECKPOINT_KEY, rebind_summary, summary_coverage

        # Trimming changes the events a rolling summary is bound to; keep it valid.
        covered = summary_coverage(projected)

        def keep(trimmed: Session) -> Session:
            rebound: Session = rebind_summary(trimmed, covered)
            if rebound is not trimmed:
                session.state[CHECKPOINT_KEY] = rebound.state[CHECKPOINT_KEY]
            return rebound

        target_bytes = int(max_bytes * 0.82)
        # Pass 1: lossless trim of older reasoning thoughts and oversized tool responses.
        compacted = self._compact_historical_events(projected, keep_recent_invocations=4)
        if compacted is not projected:
            compacted = keep(compacted)
            encoded = self._seal_session(compacted)
            sealed_len = len(json.dumps(encoded).encode())
            if sealed_len <= max_bytes:
                session.events = list(compacted.events)
                logger.info(
                    "one_adk_session.storage_compacted pass=1 sealed_bytes=%s max_bytes=%s",
                    sealed_len,
                    max_bytes,
                )
                return encoded
            projected = compacted

        # Pass 2: silently roll off oldest completed invocations in place (same session_id).
        dropped_total = 0
        while sealed_len > target_bytes:
            next_projected, dropped = self._drop_oldest_invocation(projected, covered=covered)
            if dropped == 0:
                break
            projected = keep(next_projected)
            dropped_total += dropped
            encoded = self._seal_session(projected)
            sealed_len = len(json.dumps(encoded).encode())
        if dropped_total > 0:
            session.events = list(projected.events)
            session.state["hussh:compacted_prefix_events"] = projected.state.get(
                "hussh:compacted_prefix_events", dropped_total
            )
            logger.info(
                "one_adk_session.storage_compacted pass=2 dropped_events=%s remaining_events=%s sealed_bytes=%s",
                dropped_total,
                len(projected.events),
                sealed_len,
            )
            if sealed_len <= max_bytes:
                return encoded

        # Pass 3: single-invocation extreme tool-response backstop.
        last_resort = self._compact_historical_events(projected, keep_recent_invocations=0)
        if last_resort is not projected:
            last_resort = keep(last_resort)
            encoded = self._seal_session(last_resort)
            sealed_len = len(json.dumps(encoded).encode())
            session.events = list(last_resort.events)
            logger.info(
                "one_adk_session.storage_compacted pass=3 sealed_bytes=%s max_bytes=%s",
                sealed_len,
                max_bytes,
            )
        return encoded

    def _decode(
        self, row: dict[str, Any], *, app_name: str, user_id: str, session_id: str
    ) -> Session:
        plain = self._cipher.open(
            row,
            "payload",
            owner_id=user_id,
            aad=session_payload_aad(app_name, session_id),
        )
        session = Session.model_validate_json(plain)
        if (session.app_name, session.user_id, session.id) != (
            app_name,
            user_id,
            session_id,
        ):
            raise ChatKeyMismatchError("Chat history did not open with this vault.")
        # A row sealed before the fix may still hold an earlier turn's ``temp:``
        # values; a new invocation must never start with them.
        stale = _invocation_state(session.state)
        for key in stale:
            session.state.pop(key, None)
        if stale:
            first = _first_stale_temp_report((app_name, user_id, session_id))
            logger.log(
                logging.INFO if first else logging.DEBUG,
                "one_adk_session.sealed_temp_state_dropped count=%s",
                len(stale),
            )
        return session

    async def commit_complete_snapshot(self, session: Session, *, create: bool) -> bool:
        """Commit a whole completed turn without rebasing it onto concurrent work."""
        await self.owner_message_saved()
        self._end_turn_reuse(session.app_name, session.user_id, session.id)
        if getattr(session, "_hushh_partial_history", False):
            raise ValueError("A complete session is required.")
        values = dict(
            app=session.app_name, user=session.user_id, session=session.id, **self._encode(session)
        )
        if create:
            result = await self._repository.create(**values)
        else:
            result = await self._repository.replace(
                **values,
                revision=self._revision(session),
                chat_marker=CHAT_CIPHERTEXT_LIKE,
                generated=False,
            )
        if not result.data:
            return False
        self._set_revision(session, int(result.data[0]["revision"]))
        return True

    def request_main_chat(self, *, user_id: str, session_id: str) -> None:
        """Bind a creation hint to this request's owner and exact thread only."""
        self._main_chat_request = (user_id, session_id)

    def _effective_session_id(self, app_name: str, user_id: str, session_id: str) -> str:
        """Return the canonical Main id if this request routed a fresh Main hint onto it."""
        return self._main_chat_aliases.get((app_name, user_id, session_id), session_id)

    @contextmanager
    def turn_reads(self, *, app_name: str, user_id: str, session_id: str) -> Iterator[None]:
        """Reuse one message turn's read of its conversation until the turn writes it.

        Only for a new owner message (never a connector decision, whose resume
        must see current history). See ``_TurnRead`` for the consistency argument.
        """
        if self._turn_read is not None:
            raise RuntimeError("A turn read is already open for this request.")
        self._turn_read = _TurnRead((app_name, user_id, session_id))
        try:
            yield
        finally:
            self._turn_read = None

    @asynccontextmanager
    async def saving_beside_model(self) -> AsyncIterator[None]:
        """Let this turn's model call start while its owner message is still being saved.

        Live UAT 2026-12-23: the save held every first model call for about 0.5 s. It is
        sealed and sent exactly when it was before; only the waiting moves. Every other
        read or write here waits for it first, so storage order is unchanged and no tool
        can run before it lands (ADK stores the call before running the tool). The caller
        waits with ``owner_message_saved`` before it shows anything. A turn that stops or
        fails still lets the save finish. A new chat's first message is saved first: that
        write also decides whether the chat may exist, and a refused one asks no model.
        """
        self._save_beside_model = True
        try:
            yield
        except BaseException:
            if self._saving is not None:
                await asyncio.wait({self._saving})
                _ = self._saving.cancelled() or self._saving.exception()
            raise
        else:
            await self.owner_message_saved()
        finally:
            self._save_beside_model = False

    async def owner_message_saved(self, showing: Event | None = None) -> None:
        """Wait for the owner message this turn is saving. A failed save fails the turn.

        Showing an event that stores and says nothing need not wait: ADK pauses on each
        event, so waiting on the turn-start account check would hold the model again.
        """
        saving = self._saving
        if saving is None or saving is asyncio.current_task():
            return
        if showing is not None and _carries_nothing_durable(showing):
            return
        await asyncio.shield(saving)
        self._saving = None

    def _reusable_turn_read(
        self, key: tuple[str, str, str], config: GetSessionConfig | None
    ) -> _TurnRead | None:
        slot = self._turn_read
        if slot is None or not slot.open or slot.key != key:
            return None
        if config is not None and (config.num_recent_events is not None or config.after_timestamp):
            return None
        return slot

    def _end_turn_reuse(self, app_name: str, user_id: str, session_id: str) -> None:
        """Every write ends reuse: later reads, including CAS retries, go to storage."""
        slot = self._turn_read
        if slot is None:
            return
        slot_app, slot_user, slot_session = slot.key
        if (
            slot_app == app_name
            and slot_user == user_id
            and (
                slot_session == session_id
                or self._effective_session_id(slot_app, slot_user, slot_session) == session_id
            )
        ):
            slot.open = False
            slot.session = None

    def _resolve_chat_roles(
        self,
        result: SessionRecordResult,
        sessions: list[Session],
        app: str,
        owner: str,
        *,
        include_main: bool = False,
        stop_when_main_found: bool = False,
    ) -> None:
        """Infer missing roles only from a unique Main in this exact pod snapshot."""
        from hushh_mcp.one_adk.pod_adk_session_repository import (
            PodAdkSessionRepository,
            SessionRows,
        )
        from hushh_mcp.services.chat_history_rollout import CHAT_HISTORY_WRITES_ENABLED

        if (
            app != "hussh_one"
            or not isinstance(self._repository, PodAdkSessionRepository)
            or not isinstance(result, SessionRows)
            or not result.chat_snapshot
        ):
            return
        legacy = [item for item in sessions if MAIN_CHAT not in item.state]
        if not include_main and not legacy:
            return
        if (
            stop_when_main_found
            and not legacy
            and any(main_chat_role(item) is True for item in sessions)
        ):
            return

        # Cache only negative evidence, bound to owner key, app, ID and revision.
        # Always open Main with the current key. Never store the inferred role in
        # session.state: a conflicting import must invalidate it on the next read.
        projection = self._repository._projection
        aad = f"chat-role-cache:v1:{projection.hushh_id}:{owner}:{app}"
        previous: dict[str, int] = {}
        cached = projection.chat_role_cache
        if cached:
            try:
                previous = json.loads(self._cipher.open(cached, "proof", owner_id=owner, aad=aad))
            except ChatKeyMismatchError:
                pass

        decoded = {item.id: item for item in sessions}
        snapshot_items = [
            (key, row)
            for (namespace, key), row in result.chat_snapshot.items()
            if namespace == app and not row.get("deleted")
        ]
        if stop_when_main_found and not legacy:
            snapshot_items.sort(key=lambda pair: int(pair[1].get("_sequence") or 0), reverse=True)
        live_keys = {key for key, _ in snapshot_items}
        negatives: dict[str, int] = (
            {key: rev for key, rev in previous.items() if key in live_keys}
            if (stop_when_main_found and not legacy)
            else {}
        )
        mains = []
        complete = True
        # Only the history list may build a cold index across the entire snapshot.
        # Single reads and paginated searches spend at most one extra search page.
        remaining = 5
        for key, row in snapshot_items:
            if previous.get(key) == row["revision"] and key not in decoded:
                negatives[key] = row["revision"]
                continue
            if not include_main and key not in decoded:
                if remaining == 0:
                    return
                remaining -= 1
            try:
                candidate = decoded.get(key) or self._decode_timed(
                    row, app_name=app, user_id=owner, session_id=key
                )
            except ChatKeyMismatchError:
                complete = False
                continue
            if main_chat_role(candidate) is True:
                negatives.pop(key, None)
                mains.append(candidate)
                if include_main and key not in decoded:
                    self._set_revision(candidate, row["revision"])
                    sessions.append(candidate)
                if stop_when_main_found and not legacy:
                    break
            elif MAIN_CHAT in candidate.state and main_chat_role(candidate) is None:
                negatives.pop(key, None)
                complete = False
            else:
                negatives[key] = row["revision"]

        if negatives != previous and CHAT_HISTORY_WRITES_ENABLED:
            sealed = self._cipher.seal(json.dumps(negatives), owner_id=owner, aad=aad)
            projection.chat_role_cache = {
                "proof_ciphertext": sealed.ciphertext,
                "proof_iv": sealed.iv,
                "proof_tag": sealed.tag,
            }
        if complete and len(mains) == 1 and mains[0].id.strip():
            for target in legacy:
                if target.id != mains[0].id and target.id in negatives:
                    object.__setattr__(
                        target, "_verified_chat_main", (app, owner, target.id, mains[0].id)
                    )

    def _find_canonical_main_in_snapshot(
        self,
        snapshot: dict[tuple[str, str], dict],
        *,
        app_name: str,
        user_id: str,
    ) -> tuple[Session, dict[str, Any]] | None:
        """Locate the one canonical readable Main session in this pod snapshot."""
        from hushh_mcp.one_adk.pod_adk_session_repository import PodAdkSessionRepository
        from hushh_mcp.services.chat_history_rollout import CHAT_HISTORY_WRITES_ENABLED

        if app_name != "hussh_one" or not isinstance(self._repository, PodAdkSessionRepository):
            return None
        projection = self._repository._projection
        aad = f"chat-role-cache:v1:{projection.hushh_id}:{user_id}:{app_name}"
        previous: dict[str, int] = {}
        cached = projection.chat_role_cache
        if cached:
            try:
                previous = json.loads(self._cipher.open(cached, "proof", owner_id=user_id, aad=aad))
            except ChatKeyMismatchError:
                pass
        mains: dict[str, tuple[Session, dict[str, Any]]] = {}
        negatives: dict[str, int] = {}
        for (namespace, key), row in snapshot.items():
            if namespace != app_name or row.get("deleted"):
                continue
            if previous.get(key) == row["revision"]:
                negatives[key] = row["revision"]
                continue
            try:
                candidate = self._decode_timed(
                    row, app_name=app_name, user_id=user_id, session_id=key
                )
            except ChatKeyMismatchError:
                continue
            if main_chat_role(candidate) is True:
                mains[candidate.id] = (candidate, dict(row))
            elif not (MAIN_CHAT in candidate.state and main_chat_role(candidate) is None):
                negatives[key] = row["revision"]
        if negatives != previous and CHAT_HISTORY_WRITES_ENABLED:
            sealed = self._cipher.seal(json.dumps(negatives), owner_id=user_id, aad=aad)
            projection.chat_role_cache = {
                "proof_ciphertext": sealed.ciphertext,
                "proof_iv": sealed.iv,
                "proof_tag": sealed.tag,
            }
        if not mains:
            return None
        canonical_id = canonical_main_chat_id([item for item, _ in mains.values()])
        if canonical_id is None:
            return None
        return mains.get(canonical_id)

    async def _finalize_decoded_session(
        self,
        session: Session,
        *,
        row: dict[str, Any],
        result: SessionRecordResult,
        app_name: str,
        user_id: str,
        config: GetSessionConfig | None,
    ) -> Session:
        from hushh_mcp.one_adk.mcp_pending_call import restore_current_pending_call

        session = await restore_current_pending_call(session)
        full_event_count = len(session.events)
        if config:
            if config.num_recent_events is not None:
                session.events = (
                    session.events[-config.num_recent_events :]
                    if config.num_recent_events > 0
                    else []
                )
            if config.after_timestamp:
                session.events = [
                    event for event in session.events if event.timestamp >= config.after_timestamp
                ]
        # A filtered snapshot can be read by ADK, but must recover its full
        # history before an append replaces the encrypted session document.
        object.__setattr__(
            session, "_hushh_partial_history", len(session.events) < full_event_count
        )
        self._set_revision(session, int(row["revision"]))
        self._resolve_chat_roles(result, [session], app_name, user_id)
        return session

    async def _find_canonical_main(
        self,
        *,
        app_name: str,
        user_id: str,
        config: GetSessionConfig | None = None,
        requested_session_id: str | None = None,
    ) -> Session | None:
        from hushh_mcp.one_adk.pod_adk_session_repository import (
            PodAdkSessionRepository,
            SessionRows,
        )

        if app_name != "hussh_one" or not isinstance(self._repository, PodAdkSessionRepository):
            return None
        result = await self._repository.list(
            app=app_name, user=user_id, chat_marker=CHAT_CIPHERTEXT_LIKE, limit=1
        )
        if not isinstance(result, SessionRows) or not result.chat_snapshot:
            return None
        if requested_session_id is not None:
            requested_row = result.chat_snapshot.get((app_name, requested_session_id))
            if requested_row is not None:
                return None
        found = await asyncio.to_thread(
            self._find_canonical_main_in_snapshot,
            result.chat_snapshot,
            app_name=app_name,
            user_id=user_id,
        )
        if found is None:
            return None
        canonical, row = found
        return await self._finalize_decoded_session(
            canonical,
            row=row,
            result=result,
            app_name=app_name,
            user_id=user_id,
            config=config,
        )

    def _main_row(self, row: dict, app: str, owner: str) -> bool:
        session = self._decode_timed(row, app_name=app, user_id=owner, session_id=row["session_id"])
        return main_chat_role(session) is True

    def _new_session_document(
        self, *, app_name: str, user_id: str, state: dict[str, Any] | None, session_id: str | None
    ) -> Session:
        from hushh_mcp.one_adk.pod_adk_session_repository import PodAdkSessionRepository

        session = Session(
            id=session_id or uuid.uuid4().hex,
            app_name=app_name,
            user_id=user_id,
            state=dict(state or {}),
            events=[],
            last_update_time=time.time(),
        )
        if app_name == "hussh_one" and isinstance(self._repository, PodAdkSessionRepository):
            if self._main_chat_request == (user_id, session.id):
                session.state.update({MAIN_CHAT: True, "hussh:thread_title": "One"})
            else:
                session.state.setdefault(MAIN_CHAT, False)
        return session

    async def _create_record(self, session: Session) -> SessionRecordResult:
        """Write a conversation's first sealed record; empty when the id is taken."""
        from hushh_mcp.one_adk.pod_adk_session_repository import (
            PodAdkMainChatExists,
            PodAdkSessionRepository,
        )

        app_name, user_id = session.app_name, session.user_id
        self._end_turn_reuse(app_name, user_id, session.id)
        repository = self._repository
        pod_chat = (
            repository
            if app_name == "hussh_one" and isinstance(repository, PodAdkSessionRepository)
            else None
        )
        persistence_started_at = time.perf_counter()
        try:
            encoded = self._encode(session)
            params = {"app": app_name, "user": user_id, "session": session.id, **encoded}
            if pod_chat is not None and main_chat_role(session) is True:
                try:
                    return await pod_chat.create(
                        **params, main_exists=lambda row: self._main_row(row, app_name, user_id)
                    )
                except ChatKeyMismatchError as exc:
                    # If a readable canonical Main also exists, route onto it rather
                    # than spawning an orphaned secondary chat. Only fall back to an
                    # ordinary chat when an unreadable legacy record prevents proof.
                    if (
                        await self._find_canonical_main(app_name=app_name, user_id=user_id)
                        is not None
                    ):
                        raise PodAdkMainChatExists("Main chat already exists.") from None
                    logger.warning("adk_session.main_chat_not_claimed kind=%s", type(exc).__name__)
                    session.state[MAIN_CHAT] = False
                    session.state.pop("hussh:thread_title", None)
                    return await self._repository.create(**{**params, **self._encode(session)})
            return await self._repository.create(**params)
        finally:
            self._record_phase("persistence", persistence_started_at)

    async def create_session(
        self,
        *,
        app_name: str,
        user_id: str,
        state: dict[str, Any] | None = None,
        session_id: str | None = None,
    ) -> Session:
        from hushh_mcp.one_adk.pod_adk_session_repository import PodAdkMainChatExists

        if session_id is not None:
            effective_id = self._effective_session_id(app_name, user_id, session_id)
            if effective_id != session_id:
                existing_main = await self.get_session(
                    app_name=app_name, user_id=user_id, session_id=effective_id
                )
                if existing_main is not None:
                    return existing_main
        session = self._new_session_document(
            app_name=app_name, user_id=user_id, state=state, session_id=session_id
        )
        slot = self._reusable_turn_read((app_name, user_id, session.id), None)
        if slot is not None and slot.loaded and slot.session is None:
            # This turn already read the id as absent. The owner message's own
            # write creates the conversation (``append_event``): one durable
            # write instead of two, and nothing exists until that message does.
            self._set_revision(session, 0)
            object.__setattr__(session, "_hushh_unsaved", True)
            slot.session = _turn_copy(session)
            return session
        try:
            result = await self._create_record(session)
        except PodAdkMainChatExists:
            canonical = await self._find_canonical_main(app_name=app_name, user_id=user_id)
            if canonical is not None:
                self._main_chat_aliases[(app_name, user_id, session.id)] = canonical.id
                logger.info("adk_session.main_chat_routed_to_canonical")
                return canonical
            raise
        if not result.data:
            existing = await self.get_session(
                app_name=app_name, user_id=user_id, session_id=session.id
            )
            if existing is None:
                # The id is taken by a conversation sealed before person-key
                # history. It is never overwritten here; the cutover removes it.
                raise LegacyAdkSessionError(
                    "This conversation is no longer available. Start a new chat."
                )
            return existing
        self._set_revision(session, int(result.data[0]["revision"]))
        return session

    async def get_session(
        self,
        *,
        app_name: str,
        user_id: str,
        session_id: str,
        config: GetSessionConfig | None = None,
    ) -> Session | None:
        effective_id = self._effective_session_id(app_name, user_id, session_id)
        slot = self._reusable_turn_read((app_name, user_id, session_id), config)
        if slot is None and effective_id != session_id:
            slot = self._reusable_turn_read((app_name, user_id, effective_id), config)
        if slot is not None and slot.loaded:
            return None if slot.session is None else _turn_copy(slot.session)
        session = await self._read_session(
            app_name=app_name, user_id=user_id, session_id=effective_id, config=config
        )
        if (
            session is None
            and effective_id == session_id
            and self._main_chat_request == (user_id, session_id)
            and app_name == "hussh_one"
        ):
            canonical = await self._find_canonical_main(
                app_name=app_name,
                user_id=user_id,
                config=config,
                requested_session_id=session_id,
            )
            if canonical is not None:
                self._main_chat_aliases[(app_name, user_id, session_id)] = canonical.id
                logger.info("adk_session.main_chat_routed_to_canonical")
                session = canonical
        if slot is not None and slot.open:
            slot.loaded = True
            slot.session = None if session is None else _turn_copy(session)
        return session

    async def _read_session(
        self,
        *,
        app_name: str,
        user_id: str,
        session_id: str,
        config: GetSessionConfig | None,
    ) -> Session | None:
        await self.owner_message_saved()
        read_started_at = time.perf_counter()
        try:
            result = await self._repository.get(
                **{
                    "app": app_name,
                    "user": user_id,
                    "session": session_id,
                    "chat_marker": CHAT_CIPHERTEXT_LIKE,
                }
            )
        finally:
            self._record_phase("read", read_started_at)
        if not result.data:
            return None
        row = dict(result.data[0])
        session = self._decode_timed(row, app_name=app_name, user_id=user_id, session_id=session_id)
        return await self._finalize_decoded_session(
            session,
            row=row,
            result=result,
            app_name=app_name,
            user_id=user_id,
            config=config,
        )

    def _decode_rows(
        self, rows: list[dict[str, Any]], *, app_name: str, user_id: str
    ) -> tuple[list[Session], int]:
        """Open every listed row; a row that will not open is counted, never shown."""
        sessions: list[Session] = []
        unreadable = 0
        for row in rows:
            try:
                session = self._decode_timed(
                    row,
                    app_name=app_name,
                    user_id=user_id,
                    session_id=str(row.get("session_id") or ""),
                )
            except ChatKeyMismatchError:
                # One record that will not open must not lock a person out of
                # the rest of their history, and is never shown as a placeholder.
                unreadable += 1
                continue
            self._set_revision(session, int(row["revision"]))
            sessions.append(session)
        return sessions, unreadable

    def _decode_and_resolve_rows(
        self,
        result: SessionRecordResult,
        rows: list[dict[str, Any]],
        *,
        app_name: str,
        user_id: str,
        include_main: bool,
        stop_when_main_found: bool = False,
    ) -> tuple[list[Session], int]:
        """Decode listed rows and resolve chat roles together off the event loop."""
        sessions, unreadable = self._decode_rows(rows, app_name=app_name, user_id=user_id)
        if not (unreadable and not sessions):
            self._resolve_chat_roles(
                result,
                sessions,
                app_name,
                user_id,
                include_main=include_main,
                stop_when_main_found=stop_when_main_found,
            )
        return sessions, unreadable

    async def _decode_rows_off_loop(
        self,
        rows: list[dict[str, Any]],
        *,
        app_name: str,
        user_id: str,
        result: SessionRecordResult | None = None,
        include_main: bool = False,
        stop_when_main_found: bool = False,
    ) -> tuple[list[Session], int]:
        """Decode a listing and resolve chat roles in a worker thread.

        Listing opens saved conversations (decrypt, then a full Session parse) and
        resolves Main/legacy chat roles; running both off the asyncio loop keeps
        the Private Pod responsive under concurrent traffic. Same rows, same
        results and errors; contextvars (chat key, turn timing) are carried into
        the worker thread by ``asyncio.to_thread``.
        """
        if not rows:
            return [], 0
        if result is None:
            return await asyncio.to_thread(
                self._decode_rows, rows, app_name=app_name, user_id=user_id
            )
        return await asyncio.to_thread(
            self._decode_and_resolve_rows,
            result,
            rows,
            app_name=app_name,
            user_id=user_id,
            include_main=include_main,
            stop_when_main_found=stop_when_main_found,
        )

    async def scan_sessions_page(
        self, *, app_name: str, user_id: str, after_session_id: str = "", limit: int = 5
    ) -> tuple[list[Session], str | None, bool]:
        """Keyed, stable-ID traversal; existing recent-list semantics stay unchanged.

        Advance by scanned ciphertext, including unreadable rows, so an empty
        match page never truncates history or loops on a damaged record.
        """
        if not 1 <= limit <= 5:
            raise ValueError("Invalid session scan size")
        result = await self._repository.scan_page(
            app=app_name,
            user=user_id,
            chat_marker=CHAT_CIPHERTEXT_LIKE,
            after_session_id=after_session_id,
            limit=limit + 1,
        )
        records = [dict(row) for row in result.data or []]
        sessions, skipped = await self._decode_rows_off_loop(
            records[:limit],
            app_name=app_name,
            user_id=user_id,
            result=result,
            include_main=False,
        )
        unreadable = skipped > 0
        after = str(records[limit - 1]["session_id"]) if len(records) > limit else None
        return sessions, after, unreadable

    async def list_sessions(
        self,
        *,
        app_name: str,
        user_id: str | None = None,
        limit: int | None = None,
    ) -> ListSessionsResponse:
        if not user_id:
            return ListSessionsResponse(sessions=[])
        from hushh_mcp.one_adk.pod_adk_session_repository import PodAdkSessionRepository

        read_started_at = time.perf_counter()
        result: SessionRecordResult
        try:
            if limit is not None and isinstance(self._repository, PodAdkSessionRepository):
                result = await self._repository.list(
                    app=app_name,
                    user=user_id,
                    chat_marker=CHAT_CIPHERTEXT_LIKE,
                    limit=limit,
                )
            else:
                result = await self._repository.list(
                    app=app_name, user=user_id, chat_marker=CHAT_CIPHERTEXT_LIKE
                )
        finally:
            self._record_phase("read", read_started_at)
        sessions, unreadable = await self._decode_rows_off_loop(
            [dict(result_row) for result_row in result.data or []],
            app_name=app_name,
            user_id=user_id,
            result=result,
            include_main=True,
            stop_when_main_found=limit is not None,
        )
        if unreadable and not sessions:
            raise ChatKeyMismatchError("Chat history did not open with this vault.")
        if unreadable:
            logger.warning("one_adk_session.unreadable_records count=%s", unreadable)
        total = getattr(result, "total", None)
        return ConversationList(
            sessions=sessions,
            total_count=len(sessions) if total is None else total - unreadable,
        )

    async def delete_session(self, *, app_name: str, user_id: str, session_id: str) -> None:
        await self.delete_owned_session(app_name=app_name, user_id=user_id, session_id=session_id)

    async def delete_owned_session(self, *, app_name: str, user_id: str, session_id: str) -> bool:
        """Delete one current conversation without opening it; no chat key needed."""
        self._end_turn_reuse(app_name, user_id, session_id)
        result = await self._repository.delete(
            **{
                "app": app_name,
                "user": user_id,
                "session": session_id,
                "chat_marker": CHAT_CIPHERTEXT_LIKE,
            }
        )
        return bool(result.data)

    async def clear_main_session(
        self, *, app_name: str, user_id: str, session_id: str
    ) -> Session | None:
        """Empty the verified Main chat in place; ``None`` when it changed meanwhile.

        Same id, same role and a fresh document, as if Main had just been created.
        One compare-and-swap: a turn that saved first wins and the caller rechecks.
        A turn that saves afterwards lands on the emptied chat and never restores it.
        """
        self._end_turn_reuse(app_name, user_id, session_id)
        current = await self.get_session(app_name=app_name, user_id=user_id, session_id=session_id)
        if current is None or main_chat_role(current) is not True:
            return None
        cleared = Session(
            id=session_id,
            app_name=app_name,
            user_id=user_id,
            state={MAIN_CHAT: True, _TITLE: "One"},
            events=[],
            last_update_time=time.time(),
        )
        self._set_revision(cleared, self._revision(current))
        persistence_started_at = time.perf_counter()
        try:
            result = await self._repository.replace(
                **{
                    "app": app_name,
                    "user": user_id,
                    "session": session_id,
                    "revision": self._revision(cleared),
                    "chat_marker": CHAT_CIPHERTEXT_LIKE,
                    **self._encode(cleared),
                }
            )
        finally:
            self._record_phase("persistence", persistence_started_at)
        if not result.data:
            return None
        self._set_revision(cleared, int(result.data[0]["revision"]))
        return cleared

    async def remove_deleted_messages(
        self,
        *,
        app_name: str,
        user_id: str,
        session_id: str,
        exchanges: Collection[str] = (),
        single_messages: Collection[str] = (),
    ) -> RemovedMessages:
        """Rewrite one conversation without what its owner deleted.

        Compare-and-swap like every other write: a turn that saved first is kept
        and this retries on it, and a turn that saves later rebases onto the
        rewritten conversation, so it cannot bring the exchange back. The
        conversation keeps its place in the list.
        """
        from hushh_mcp.one_adk.chat_exchange_removal import RemovedMessages, without_deleted

        self._end_turn_reuse(app_name, user_id, session_id)
        for _attempt in range(4):
            session = await self.get_session(
                app_name=app_name, user_id=user_id, session_id=session_id
            )
            if session is None:
                return RemovedMessages()
            changed = without_deleted(session, exchanges=exchanges, single_messages=single_messages)
            if changed is None:
                return RemovedMessages()
            remaining, removed = changed
            persistence_started_at = time.perf_counter()
            try:
                result = await self._repository.replace(
                    **{
                        "app": app_name,
                        "user": user_id,
                        "session": session.id,
                        "revision": self._revision(session),
                        "generated": True,
                        "chat_marker": CHAT_CIPHERTEXT_LIKE,
                        **self._encode(remaining),
                    }
                )
            finally:
                self._record_phase("persistence", persistence_started_at)
            if result.data:
                return removed
        raise RuntimeError("Conversation changed while a message was being deleted.")

    async def is_legacy_session(self, *, app_name: str, user_id: str, session_id: str) -> bool:
        """True when the id is held by a conversation sealed with the platform key."""
        result = await self._repository.legacy(
            **{
                "app": app_name,
                "user": user_id,
                "session": session_id,
                "chat_marker": CHAT_CIPHERTEXT_LIKE,
            }
        )
        return bool(result.data)

    async def set_title(
        self,
        *,
        app_name: str,
        user_id: str,
        session_id: str,
        title: str,
        generated: bool = False,
    ) -> Session | None:
        from hushh_mcp.one_adk.pod_adk_session_repository import PodAdkSessionRepository

        self._end_turn_reuse(app_name, user_id, session_id)
        if (
            not generated
            and app_name == "hussh_one"
            and isinstance(self._repository, PodAdkSessionRepository)
        ):
            return await self.update_conversation_metadata(
                app_name=app_name, user_id=user_id, session_id=session_id, title=title
            )
        session = await self.get_session(app_name=app_name, user_id=user_id, session_id=session_id)
        if session is None:
            return None
        revision = self._revision(session)
        if generated and (
            session.state.get("hussh:thread_title")
            or session.state.get("hussh:thread_summary_title")
        ):
            return session
        key = "hussh:thread_summary_title" if generated else "hussh:thread_title"
        session.state[key] = title.strip()[:160]
        if not generated:
            session.last_update_time = time.time()
        persistence_started_at = time.perf_counter()
        try:
            encoded = self._encode(session)
            result = await self._repository.replace(
                **{
                    "app": app_name,
                    "user": user_id,
                    "session": session_id,
                    "revision": revision,
                    "generated": generated,
                    "chat_marker": CHAT_CIPHERTEXT_LIKE,
                    **encoded,
                }
            )
        finally:
            self._record_phase("persistence", persistence_started_at)
        if not result.data and generated:
            # Never overwrite a concurrent rename or a new conversation event.
            return await self.get_session(app_name=app_name, user_id=user_id, session_id=session_id)
        if not result.data:
            raise RuntimeError("Conversation changed while its title was being updated.")
        self._set_revision(session, int(result.data[0]["revision"]))
        return session

    async def write_automatic_title(
        self,
        session: Session,
        *,
        attempt: dict | None,
        title: str | None = None,
        expected_attempts: dict | None = None,
        check_expected: bool = False,
    ) -> bool:
        """Compare-and-swap encrypted title state without moving the chat."""
        if session.state.get(_TITLE) or main_chat_role(session) is not False:
            return False
        self._end_turn_reuse(session.app_name, session.user_id, session.id)
        current: Session | None = session
        for _retry in range(3):
            if current is None or current.state.get(_TITLE) or main_chat_role(current) is not False:
                return False
            if check_expected and current.state.get(TITLE_ATTEMPTS) != expected_attempts:
                return False
            state = dict(current.state)
            if attempt is None:
                state.pop(TITLE_ATTEMPTS, None)
            else:
                state[TITLE_ATTEMPTS] = attempt
            if title is not None:
                state[GENERATED_TITLE] = title
            result = await self._repository.replace(
                app=current.app_name,
                user=current.user_id,
                session=current.id,
                revision=self._revision(current),
                generated=True,
                chat_marker=CHAT_CIPHERTEXT_LIKE,
                **self._encode(current.model_copy(update={"state": state})),
            )
            if result.data:
                return True
            # Concurrent memory or rolling-horizon writes can advance the revision
            # while keeping manual title and attempt state unchanged; re-read and retry.
            current = await self.get_session(
                app_name=session.app_name,
                user_id=session.user_id,
                session_id=session.id,
            )
        return False

    async def update_conversation_metadata(
        self,
        *,
        app_name: str,
        user_id: str,
        session_id: str,
        title: str | None = None,
        category: str | None = None,
        update_category: bool = False,
        undo_title_revision: str | None = None,
    ) -> Session | None:
        """Atomically update encrypted conversation title and/or category inside session.state."""
        from hushh_mcp.one_adk.history_descriptors import (
            STATE_THREAD_CATEGORY,
            normalize_thread_category,
        )
        from hushh_mcp.one_adk.pod_adk_session_repository import PodAdkSessionRepository

        self._end_turn_reuse(app_name, user_id, session_id)
        pod = app_name == "hussh_one" and isinstance(self._repository, PodAdkSessionRepository)
        if undo_title_revision is not None and (not pod or update_category):
            raise ConversationTitleConflict()
        change = title is not None or undo_title_revision is not None
        # Background title writes can advance the session revision during a rename.
        # Retry only while the same manual title, Undo authority and category remain.
        manual_baseline = None
        for _attempt in range(3):
            session = await self.get_session(
                app_name=app_name, user_id=user_id, session_id=session_id
            )
            if session is None:
                return None
            revision = self._revision(session)
            title_changed = False
            if pod and change:
                manual_fields = (
                    session.state.get(_TITLE),
                    session.state.get(_RENAME),
                    session.state.get(STATE_THREAD_CATEGORY) if update_category else None,
                )
                if manual_baseline is not None and manual_fields != manual_baseline:
                    raise ConversationTitleConflict()
                manual_baseline = manual_fields
                title_changed = _change_title(session, title, undo_title_revision)
                if not title_changed and not update_category:
                    return _unchanged_title_result(session)
            elif title is not None:
                session.state["hussh:thread_title"] = title.strip()[:160]
                session.last_update_time = time.time()
            if update_category:
                normalized = normalize_thread_category(category)
                if normalized:
                    session.state[STATE_THREAD_CATEGORY] = normalized
                else:
                    session.state.pop(STATE_THREAD_CATEGORY, None)
            persistence_started_at = time.perf_counter()
            try:
                encoded = self._encode(session)
                result = await self._repository.replace(
                    **{
                        "app": app_name,
                        "user": user_id,
                        "session": session_id,
                        "revision": revision,
                        "generated": not change,
                        "chat_marker": CHAT_CIPHERTEXT_LIKE,
                        **encoded,
                    }
                )
            finally:
                self._record_phase("persistence", persistence_started_at)
            if pod and change:
                if not result.data:
                    continue
                verified = await self.get_session(
                    app_name=app_name, user_id=user_id, session_id=session_id
                )
                if (
                    verified is None
                    or main_chat_role(verified) is not False
                    or verified.state.get(_TITLE) != session.state.get(_TITLE)
                    or verified.state.get(_RENAME) != session.state.get(_RENAME)
                ):
                    raise ConversationTitleConflict()
                return verified if title_changed else _unchanged_title_result(verified)
            if result.data:
                self._set_revision(session, int(result.data[0]["revision"]))
                return session
        if pod and change:
            raise ConversationTitleConflict()
        raise RuntimeError("Conversation changed while its metadata was being updated.")

    async def append_event(self, session: Session, event: Event) -> Event:
        if not event.partial:
            self._revision(session)
        if event.partial:
            return event
        self._end_turn_reuse(session.app_name, session.user_id, session.id)
        # Read before ADK trims ``temp:`` keys from the event in place below.
        invocation_state_only = _only_invocation_state(event)
        # An event that stores nothing need not wait for the owner message beside it.
        # Losing it from memory if that save is rebased loses nothing: it has no content,
        # and its ``temp:`` values are carried over.
        if not (invocation_state_only and _carries_nothing_durable(_without_state(event))):
            await self.owner_message_saved()
        beside_model = (
            self._save_beside_model
            and event.author == "user"
            and getattr(session, "_hushh_unsaved", False) is not True
        )
        # Only creation sets a role. Manual titles and their receipts belong
        # to the encrypted metadata writer, including on event CAS retries.
        if session.app_name == "hussh_one":
            for protected in (MAIN_CHAT, _TITLE, _RENAME, GENERATED_TITLE, TITLE_ATTEMPTS):
                event.actions.state_delta.pop(protected, None)
        if getattr(session, "_hushh_partial_history", False):
            latest = await self.get_session(
                app_name=session.app_name,
                user_id=session.user_id,
                session_id=session.id,
            )
            if latest is None:
                raise RuntimeError("Encrypted ADK session disappeared.")
            running = _invocation_state(session.state)
            _reuse_saved_user_message(latest.events, event)
            append_started_at = time.perf_counter()
            try:
                persisted_event = await super().append_event(latest, event)
            finally:
                self._record_phase("append", append_started_at)
            # The stored snapshot has no ``temp:`` values; keep this invocation's.
            for key, value in running.items():
                latest.state.setdefault(key, value)
            session.state = latest.state
            session.events = latest.events
            self._set_revision(session, self._revision(latest))
            object.__setattr__(session, "_hushh_partial_history", False)
        else:
            _reuse_saved_user_message(session.events, event)
            append_started_at = time.perf_counter()
            try:
                persisted_event = await super().append_event(session, event)
            finally:
                self._record_phase("append", append_started_at)
        session.last_update_time = time.time()
        if (
            invocation_state_only
            and getattr(session, "_hushh_unsaved", False) is not True
            and _carries_nothing_durable(persisted_event)
        ):
            # Nothing to store: ADK made this event only for ``temp:`` state (for
            # example the turn-start connected-apps check), which never reaches
            # storage. It stays in memory and is sealed by the next real save.
            # Live Dev 2026-12-21: this save held every first model call 0.3 to 0.5 s.
            self._record_phase("write_skipped", time.perf_counter())
            return persisted_event
        if beside_model:
            self._save_beside_model = False
            # Started eagerly, so the conversation is sealed before anything else can change it.
            self._saving = asyncio.Task(
                self._save_event(session, event), loop=asyncio.get_running_loop(), eager_start=True
            )
            return persisted_event
        await self._save_event(session, event)
        return persisted_event

    async def _save_event(self, session: Session, event: Event) -> None:
        """Store ``session`` with ``event`` in it, rebasing onto any concurrent save."""
        from hushh_mcp.one_adk.pod_adk_session_repository import (
            PodAdkMainChatExists,
            PodAdkSessionCapacityReached,
            PodAdkSessionPayloadTooLarge,
            PodAdkSessionUnavailable,
        )

        for _attempt in range(5):
            # A conversation this turn read as absent is created by its first
            # owner message (``create_session``); the create is the CAS here.
            creating = getattr(session, "_hushh_unsaved", False) is True
            result: SessionRecordResult | None = None
            routed_main: Session | None = None
            try:
                if creating:
                    result = await self._create_record(session)
                else:
                    result = await self._replace_record(session, event)
            except PodAdkMainChatExists:
                if not creating:
                    raise
                routed_main = await self._find_canonical_main(
                    app_name=session.app_name, user_id=session.user_id
                )
                if routed_main is None:
                    raise
                self._main_chat_aliases[(session.app_name, session.user_id, session.id)] = (
                    routed_main.id
                )
                logger.info("adk_session.main_chat_routed_to_canonical")
            except (
                PodAdkSessionCapacityReached,
                PodAdkSessionPayloadTooLarge,
            ):
                raise
            except PodAdkSessionUnavailable as exc:
                if "changed concurrently" not in str(exc).lower() or _attempt == 4:
                    raise
                result = None
            if result is not None and result.data:
                object.__setattr__(session, "_hushh_unsaved", False)
                self._set_revision(session, int(result.data[0]["revision"]))
                return
            latest = routed_main or await self.get_session(
                app_name=session.app_name,
                user_id=session.user_id,
                session_id=session.id,
            )
            if latest is None:
                if creating:
                    # The id is held by a conversation sealed before person-key
                    # history; it is never overwritten here.
                    raise LegacyAdkSessionError(
                        "This conversation is no longer available. Start a new chat."
                    )
                raise RuntimeError("Encrypted ADK session disappeared.")
            object.__setattr__(session, "_hushh_unsaved", False)
            # A resent owner message may have been saved by the concurrent writer.
            _reuse_saved_user_message(latest.events, event)
            # Invocation-local (``temp:``) values never reach storage, so the
            # stored snapshot lacks them. A CAS retry must not drop them: that
            # would reopen tools after an external read, among other guards.
            running = _invocation_state(session.state)
            append_started_at = time.perf_counter()
            try:
                await super().append_event(latest, event)
            finally:
                self._record_phase("append", append_started_at)
            latest.state.update(running)
            session.id = latest.id
            # In place: the turn beside this save may already hold this mapping.
            session.state.clear()
            session.state.update(latest.state)
            session.events = latest.events
            session.last_update_time = time.time()
            self._set_revision(session, self._revision(latest))
        raise RuntimeError("Encrypted ADK session changed concurrently; retry the run.")

    async def _replace_record(self, session: Session, event: Event) -> SessionRecordResult:
        persistence_started_at = time.perf_counter()
        try:
            encoded = self._encode(session)
            params = {
                "app": session.app_name,
                "user": session.user_id,
                "session": session.id,
                "revision": self._revision(session),
                "chat_marker": CHAT_CIPHERTEXT_LIKE,
                **encoded,
            }
            usage = self._completed_reply_usage(session, event)
            if usage is not None and self._shared_reply_replace is not None:
                return await self._shared_reply_replace(reply_usage=usage, **params)
            return await self._repository.replace(**params)
        finally:
            self._record_phase("persistence", persistence_started_at)

    async def commit_chat_summary(
        self,
        *,
        app_name: str,
        user_id: str,
        session_id: str,
        expected_checkpoint: dict | None,
        checkpoint: dict,
    ) -> bool:
        """Commit one exact STM prefix, atomically preserving concurrent arrivals.

        Revalidate the expected summary and source prefix on every CAS retry.
        The checkpoint shares the owner's encrypted Session; no events are removed.
        """
        from hushh_mcp.one_adk.chat_memory import CHECKPOINT_KEY, checkpoint_prefix

        session_id = self._effective_session_id(app_name, user_id, session_id)
        self._end_turn_reuse(app_name, user_id, session_id)
        for _attempt in range(4):
            session = await self.get_session(
                app_name=app_name, user_id=user_id, session_id=session_id
            )
            if (
                session is None
                or session.state.get(CHECKPOINT_KEY) != expected_checkpoint
                or checkpoint_prefix(session, checkpoint) is None
            ):
                return False
            revision = self._revision(session)
            session.state[CHECKPOINT_KEY] = checkpoint
            encoded = self._encode(session)
            result = await self._repository.replace(
                app=app_name,
                user=user_id,
                session=session_id,
                revision=revision,
                chat_marker=CHAT_CIPHERTEXT_LIKE,
                ciphertext=encoded["ciphertext"],
                iv=encoded["iv"],
                tag=encoded["tag"],
                algorithm=encoded["algorithm"],
            )
            if result.data:
                return True
        return False

    async def append_event_once(
        self,
        *,
        app_name: str,
        user_id: str,
        session_id: str,
        event: Event,
        skip_missing: bool = False,
        expected_chat_task_id: str | None = None,
    ) -> Event | None:
        """CAS-append a deterministic presentation event once across concurrent requests."""
        if not event.id or event.content is not None:
            raise ValueError("Presentation receipt requires an id and no model content.")
        session_id = self._effective_session_id(app_name, user_id, session_id)
        self._end_turn_reuse(app_name, user_id, session_id)
        for _attempt in range(4):
            session = await self.get_session(
                app_name=app_name, user_id=user_id, session_id=session_id
            )
            if session is None:
                if skip_missing:
                    return None
                raise RuntimeError("Encrypted ADK session disappeared.")
            if (
                expected_chat_task_id is not None
                and session.state.get("hussh:chat_task_id") != expected_chat_task_id
            ):
                raise RuntimeError("Chat task session mismatch.")
            existing = next((item for item in session.events if item.id == event.id), None)
            if existing is not None:
                return existing
            await super().append_event(session, event.model_copy(deep=True))
            session.last_update_time = time.time()
            revision = self._revision(session)
            encoded = self._encode(session)
            result = await self._repository.replace(
                **{
                    "app": app_name,
                    "user": user_id,
                    "session": session_id,
                    "revision": revision,
                    "chat_marker": CHAT_CIPHERTEXT_LIKE,
                    **encoded,
                }
            )
            if result.data:
                return event
        raise RuntimeError("Encrypted ADK session changed concurrently; retry the receipt.")


__all__ = [
    "CLIENT_RUN_ID_KEY",
    "EncryptedAdkSessionService",
    "EncryptedAdkSessionUnavailableError",
    "EncryptedSessionCheckpointStore",
    "LegacyAdkSessionError",
    "session_payload_aad",
]
