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


def chat_counts(listed: Any) -> dict[str, int]:
    """All conversations, and all except Main. Two Main claims hide neither."""
    total = getattr(listed, "total_count", len(listed.sessions))
    mains = sum(main_chat_role(item) is True for item in listed.sessions)
    return {"total_count": total, "focused_count": total - (mains == 1)}


def recent_chats(sessions: list[Any], limit: int, main_id: str = "") -> list[Any]:
    """Reserve a place for Main even when newer secondary chats fill the window."""
    ordered = sorted(sessions, key=lambda item: item.last_update_time, reverse=True)
    recent = ordered[:limit]
    main = [item for item in ordered if main_chat_role(item, main_id) is True]
    if len(main) == 1 and all(item.id != main[0].id for item in recent):
        recent[-1:] = main
    return recent
