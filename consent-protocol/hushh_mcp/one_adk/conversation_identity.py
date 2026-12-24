"""Conversation roles belong to owner-verified session state, never display text."""

from typing import Any

MAIN_CHAT = "hussh:is_main_chat"
REQUEST_MAIN_CHAT = "temp:hussh:request_main_chat"


def main_chat_role(session: Any, main_id: str = "") -> bool | None:
    """Missing or conflicting evidence is read-only until identity is resolved."""
    state = session.state or {}
    role = state.get(MAIN_CHAT)
    if MAIN_CHAT in state and type(role) is not bool:
        return None
    proof = getattr(session, "_verified_chat_main", None)
    if proof:
        if proof[:3] != (session.app_name, session.user_id, session.id):
            return None
        if main_id and main_id != proof[3]:
            return None
        main_id = proof[3]
    if main_id:
        if not isinstance(session.id, str) or not session.id.strip():
            return None
        matches = session.id == main_id
        if role is None:
            # A raw caller hint cannot resolve an unmarked legacy record.
            return False if proof and not matches else None
        return role if role is matches else None
    return role


def canonical_main_chat_id(sessions: list[Any], main_id: str = "") -> str | None:
    """Deterministically select one canonical Main chat when >=1 session claims Main."""
    mains = [
        item
        for item in sessions
        if main_chat_role(item, main_id) is True
        and isinstance(getattr(item, "id", None), str)
        and item.id.strip()
    ]
    if not mains:
        return None
    winner = max(
        mains,
        key=lambda item: (
            float(getattr(item, "last_update_time", 0.0) or 0.0),
            str(item.id),
        ),
    )
    return str(winner.id)


def resolved_main_chat_role(session: Any, canonical_main_id: str | None) -> bool | None:
    """Expose only the canonical Main as True; older conflicting legacy Mains stay readable."""
    role = main_chat_role(session)
    if role is True and canonical_main_id is not None:
        return bool(session.id == canonical_main_id)
    return role


def chat_counts(listed: Any) -> dict[str, int]:
    """All conversations, and all except the one canonical Main."""
    total = getattr(listed, "total_count", len(listed.sessions))
    has_main = canonical_main_chat_id(listed.sessions) is not None
    return {"total_count": total, "focused_count": max(0, total - (1 if has_main else 0))}


def recent_chats(sessions: list[Any], limit: int, main_id: str = "") -> list[Any]:
    """Reserve a place for the canonical Main even when newer secondary chats fill the window."""
    ordered = sorted(
        sessions,
        key=lambda item: (float(getattr(item, "last_update_time", 0.0) or 0.0), str(item.id)),
        reverse=True,
    )
    recent = ordered[:limit]
    canonical_id = canonical_main_chat_id(ordered, main_id)
    if canonical_id is not None and all(item.id != canonical_id for item in recent):
        canonical = next((item for item in ordered if item.id == canonical_id), None)
        if canonical is not None and recent:
            recent[-1:] = [canonical]
    return recent
