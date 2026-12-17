"""Transaction-borrowing opaque People cards; no agent turn or information copy."""

from __future__ import annotations

import re
from collections.abc import Callable, Generator
from typing import Any, Literal
from uuid import NAMESPACE_URL, UUID, uuid4, uuid5

from hushh_mcp.services.direct_messages_service import DirectMessageCipher, DirectMessagesError

CardKind = Literal["answer-request", "info-request", "location-share", "location-request"]
_CARD_REFERENCE = re.compile(
    r"\[(answer-request|info-request|location-share|location-request):([0-9a-fA-F-]{36})\]"
)


def card_notification_authority(
    content: str, sender: str, recipient: str
) -> tuple[str, dict] | None:
    """Only the domain resource's participants can suppress its duplicate DM push."""
    match = _CARD_REFERENCE.fullmatch(content)
    if not match:
        return None
    try:
        identifier = str(UUID(match[2]))
    except ValueError:
        return None
    table, key, sender_column, recipient_column = {
        "answer-request": (
            "pkm_answer_requests",
            "request_id",
            "requester_user_id",
            "owner_user_id",
        ),
        "info-request": (
            "one_information_request_bundles",
            "bundle_id",
            "requester_user_id",
            "subject_user_id",
        ),
        "location-share": ("one_location_share_grants", "id", "owner_user_id", "recipient_user_id"),
        "location-request": (
            "one_location_access_requests",
            "id",
            "requester_user_id",
            "owner_user_id",
        ),
    }[match[1]]
    # Closed identifiers above; every external value remains a bound parameter.
    return (
        f"SELECT 1 AS owned FROM {table} WHERE {key}=CAST(:id AS UUID) "  # nosec B608
        f"AND {sender_column}=:sender AND {recipient_column}=:recipient",
        {"id": identifier, "sender": sender, "recipient": recipient},
    )


def suppress_owned_card_push(
    execute: Callable[..., Any], *, content: str, sender: str, recipient: str, message_id: str
) -> None:
    authority = card_notification_authority(content, sender, recipient)
    if authority:
        if not execute(*authority):
            raise DirectMessagesError(
                "DIRECT_MESSAGE_REFERENCE_FORBIDDEN",
                "This shared card is unavailable for this conversation.",
                status_code=403,
            )
        suppressed = execute(
            "UPDATE direct_message_push_outbox SET status='suppressed' "
            "WHERE message_id=CAST(:id AS UUID) AND recipient_user_id=:recipient "
            "AND status='pending' RETURNING message_id",
            {"id": message_id, "recipient": recipient},
        )
        if not suppressed:
            raise RuntimeError("people_card_push_not_suppressed")


def _steps(
    *, sender: str, recipient: str, kind: CardKind, resource_id: str
) -> Generator[tuple[str, dict], dict | None, str | None]:
    """One write protocol shared by synchronous and asynchronous transaction ports."""
    from hushh_mcp.services.direct_messages_service import ACTIVE_DIRECT_MESSAGE_EDGE_SQL

    identifier = str(UUID(resource_id))
    if kind not in {"answer-request", "info-request", "location-share", "location-request"}:
        raise ValueError("unsupported_people_card")
    params = {"sender_user_id": sender, "recipient_user_id": recipient}
    if sender == recipient or not (yield ACTIVE_DIRECT_MESSAGE_EDGE_SQL, params):
        return None
    content = f"[{kind}:{identifier}]"
    authority = card_notification_authority(content, sender, recipient)
    if authority and not (yield authority):
        raise ValueError("people_card_request_not_owned")
    message_id = str(
        uuid5(NAMESPACE_URL, f"hussh:people-card:{kind}:{identifier}:{sender}:{recipient}")
    )
    yield (
        "INSERT INTO conversations (id,participant_a_user_id,participant_b_user_id) "
        "VALUES (CAST(:id AS UUID),LEAST(:sender_user_id,:recipient_user_id),"
        "GREATEST(:sender_user_id,:recipient_user_id)) "
        "ON CONFLICT (participant_a_user_id,participant_b_user_id) DO NOTHING RETURNING id",
        {**params, "id": str(uuid4())},
    )
    pair = yield (
        "SELECT id FROM conversations WHERE participant_a_user_id=LEAST(:sender_user_id,:recipient_user_id) "
        "AND participant_b_user_id=GREATEST(:sender_user_id,:recipient_user_id) FOR UPDATE",
        params,
    )
    if not pair:
        raise RuntimeError("people_card_conversation_missing")
    conversation = str(pair["id"])
    previous = yield (
        "SELECT * FROM messages WHERE id=CAST(:id AS UUID) FOR UPDATE",
        {"id": message_id},
    )
    cipher = DirectMessageCipher()
    if previous:
        if (
            str(previous["conversation_id"]) != conversation
            or previous["sender_user_id"] != sender
            or cipher.open(previous) != content
        ):
            raise ValueError("people_card_retry_conflict")
        # A resource retry must never resurrect or re-notify a deleted card.
        return message_id
    envelope = cipher.seal(
        content, conversation_id=conversation, message_id=message_id, sender_user_id=sender
    )
    yield (
        "INSERT INTO messages (id,conversation_id,sender_user_id,content_ciphertext,content_iv,content_algorithm) "
        "VALUES (CAST(:id AS UUID),CAST(:conversation AS UUID),:sender,:content_ciphertext,:content_iv,:content_algorithm) RETURNING id",
        {"id": message_id, "conversation": conversation, "sender": sender, **envelope},
    )
    if authority:
        suppressed = yield (
            "UPDATE direct_message_push_outbox SET status='suppressed' "
            "WHERE message_id=CAST(:id AS UUID) AND recipient_user_id=:recipient "
            "AND status='pending' RETURNING message_id",
            {"id": message_id, "recipient": recipient},
        )
        if not suppressed:
            raise RuntimeError("people_card_push_not_suppressed")
    return message_id


def mirror_people_card(connection: Any, **card: Any) -> str | None:
    from sqlalchemy import text

    from hushh_mcp.services.connection_graph_service import lock_connection_graph_users

    lock_connection_graph_users(connection, user_ids=[card["sender"], card["recipient"]])
    steps = _steps(**card)
    row = None
    while True:
        try:
            sql, params = steps.send(row)
        except StopIteration as done:
            return done.value
        row = connection.execute(text(sql), params).mappings().first()


async def mirror_people_card_async(connection: Any, **card: Any) -> str | None:
    from sqlalchemy import text
    from sqlalchemy.dialects.postgresql.asyncpg import dialect

    from hushh_mcp.services.connection_graph_service import lock_connection_graph_users_async

    await lock_connection_graph_users_async(
        connection, user_ids=[card["sender"], card["recipient"]]
    )
    steps = _steps(**card)
    row = None
    while True:
        try:
            sql, params = steps.send(row)
        except StopIteration as done:
            return done.value
        compiled = text(sql).bindparams(**params).compile(dialect=dialect())
        row = await connection.fetchrow(
            str(compiled), *(compiled.params[key] for key in compiled.positiontup)
        )
