"""Participant-owned chat metadata. Never grants message access or changes history."""

from __future__ import annotations

from datetime import datetime
from typing import Any
from uuid import UUID

from sqlalchemy import text

from db.db_client import get_db


class DirectMessagePreferencesError(ValueError):
    def __init__(self, code: str, message: str, status_code: int = 400):
        super().__init__(message)
        self.code = code
        self.status_code = status_code


def _timestamp(value: Any) -> str | None:
    return value.isoformat() if isinstance(value, datetime) else None


def _view(row: Any) -> dict[str, Any]:
    return {
        "conversationId": str(row["conversation_id"]),
        "muted": row["muted"],
        "favorite": row["favorite"],
        "pinnedAt": _timestamp(row["pinned_at"]),
        "archivedAt": _timestamp(row["archived_at"]),
        "updatedAt": _timestamp(row["updated_at"]),
    }


_FIELDS = frozenset({"muted", "favorite", "pinned", "archived"})
_NOT_FOUND = "This conversation is unavailable."


class DirectMessagePreferencesService:
    def __init__(self, db: Any = None):
        self._db = db if db is not None else get_db()

    @staticmethod
    def _keys(viewer: str, conversation_id: str) -> dict[str, str]:
        if not isinstance(viewer, str) or not viewer.strip() or len(viewer) > 128:
            raise DirectMessagePreferencesError(
                "AUTH_REQUIRED", "Sign in to manage this chat.", 401
            )
        try:
            conversation = str(UUID(str(conversation_id)))
        except (ValueError, TypeError, AttributeError) as exc:
            raise DirectMessagePreferencesError(
                "CONVERSATION_UNAVAILABLE", _NOT_FOUND, 404
            ) from exc
        return {"viewer": viewer, "conversation": conversation}

    def get(self, viewer: str, conversation_id: str) -> dict[str, Any]:
        parameters = self._keys(viewer, conversation_id)
        with self._db.engine.begin() as connection:
            row = (
                connection.execute(
                    text("""SELECT c.id AS conversation_id,COALESCE(p.muted,FALSE) AS muted,
                  COALESCE(p.favorite,FALSE) AS favorite,p.pinned_at,p.archived_at,p.updated_at
                FROM conversations c
                LEFT JOIN direct_message_conversation_preferences p
                  ON p.conversation_id=c.id AND p.user_id=:viewer
                WHERE c.id=CAST(:conversation AS UUID)
                  AND :viewer IN(c.participant_a_user_id,c.participant_b_user_id)"""),
                    parameters,
                )
                .mappings()
                .first()
            )
        if row is None:
            raise DirectMessagePreferencesError("CONVERSATION_UNAVAILABLE", _NOT_FOUND, 404)
        return _view(row)

    def update(self, viewer: str, conversation_id: str, changes: dict[str, bool]) -> dict[str, Any]:
        parameters: dict[str, Any] = self._keys(viewer, conversation_id)
        if (
            not changes
            or not set(changes) <= _FIELDS
            or any(type(v) is not bool for v in changes.values())
        ):
            raise DirectMessagePreferencesError(
                "PREFERENCES_INVALID", "Choose the chat settings to change.", 422
            )
        parameters.update({key: changes.get(key) for key in _FIELDS})
        # Participant-only historical access deliberately has no active-edge
        # send gate: a disconnected or blocked chat can still be muted.
        with self._db.engine.begin() as connection:
            row = (
                connection.execute(
                    text("""INSERT INTO direct_message_conversation_preferences AS p
                  (user_id,conversation_id,muted,favorite,pinned_at,archived_at)
                SELECT :viewer,c.id,COALESCE(CAST(:muted AS BOOLEAN),FALSE),
                  COALESCE(CAST(:favorite AS BOOLEAN),FALSE),
                  CASE WHEN CAST(:pinned AS BOOLEAN) IS TRUE THEN clock_timestamp() END,
                  CASE WHEN CAST(:archived AS BOOLEAN) IS TRUE THEN clock_timestamp() END
                FROM conversations c WHERE c.id=CAST(:conversation AS UUID)
                  AND :viewer IN(c.participant_a_user_id,c.participant_b_user_id)
                ON CONFLICT(user_id,conversation_id) DO UPDATE SET
                  muted=COALESCE(CAST(:muted AS BOOLEAN),p.muted),
                  favorite=COALESCE(CAST(:favorite AS BOOLEAN),p.favorite),
                  pinned_at=CASE WHEN CAST(:pinned AS BOOLEAN) IS NULL THEN p.pinned_at
                    WHEN CAST(:pinned AS BOOLEAN) THEN COALESCE(p.pinned_at,clock_timestamp()) END,
                  archived_at=CASE WHEN CAST(:archived AS BOOLEAN) IS NULL THEN p.archived_at
                    WHEN CAST(:archived AS BOOLEAN) THEN COALESCE(p.archived_at,clock_timestamp()) END,
                  updated_at=CASE WHEN
                    (CAST(:muted AS BOOLEAN) IS NOT NULL AND CAST(:muted AS BOOLEAN) IS DISTINCT FROM p.muted)
                    OR (CAST(:favorite AS BOOLEAN) IS NOT NULL AND CAST(:favorite AS BOOLEAN) IS DISTINCT FROM p.favorite)
                    OR (CAST(:pinned AS BOOLEAN) IS NOT NULL AND CAST(:pinned AS BOOLEAN) IS DISTINCT FROM (p.pinned_at IS NOT NULL))
                    OR (CAST(:archived AS BOOLEAN) IS NOT NULL AND CAST(:archived AS BOOLEAN) IS DISTINCT FROM (p.archived_at IS NOT NULL))
                    THEN clock_timestamp() ELSE p.updated_at END
                RETURNING conversation_id,muted,favorite,pinned_at,archived_at,updated_at"""),
                    parameters,
                )
                .mappings()
                .first()
            )
        if row is None:
            raise DirectMessagePreferencesError("CONVERSATION_UNAVAILABLE", _NOT_FOUND, 404)
        return _view(row)
