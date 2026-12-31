"""Secure Vault login cards for typed Chat: save a login, or send one to a person.

Both tools only offer a card. The username and password are typed into the card
on the person's device, sealed with their vault key (save) or with the
recipient's device key (send), and never pass through One, the model or these
results. A result carries a website name, a person's name as typed and a timer:
nothing that opens an account.
"""

from __future__ import annotations

from typing import Any
from uuid import uuid4

from google.adk.tools import ToolContext

from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
from hushh_mcp.one_adk.history_projection import _record
from hushh_mcp.one_adk.state_keys import STATE_USER_ID

SAVE_LOGIN_CARD_TYPE = "one.vault_login_save.v1"
SHARE_LOGIN_CARD_TYPE = "one.vault_login_share.v1"
SHARE_LOGIN_MINUTES = (5, 10, 30, 60, 1440)
DEFAULT_SHARE_LOGIN_MINUTES = 10

_HOST_CHARS = frozenset("abcdefghijklmnopqrstuvwxyz0123456789.-")
_OFFER_CHARS = frozenset("0123456789abcdef")


def _available(tool_context: ToolContext) -> bool:
    state = tool_context.state
    return state.get(STATE_EXECUTION_SURFACE) == "typed_chat" and bool(state.get(STATE_USER_ID))


def website_host(value: Any) -> str:
    """'https://www.Netflix.com/login' -> 'netflix.com'; anything else -> ''."""
    if not isinstance(value, str):
        return ""
    text = value.strip().lower()
    if "://" in text:
        text = text.split("://", 1)[1]
    text = text.split("/", 1)[0].split("?", 1)[0].split("#", 1)[0]
    if "@" in text or ":" in text:
        return ""
    if text.startswith("www."):
        text = text[4:]
    if (
        not text
        or len(text) > 253
        or "." not in text
        or text.startswith((".", "-"))
        or text.endswith((".", "-"))
        or ".." in text
        or any(char not in _HOST_CHARS for char in text)
    ):
        return ""
    return text


def person_hint(value: Any) -> str:
    """A name as the person typed it, for the card's search box only."""
    if not isinstance(value, str):
        return ""
    cleaned = " ".join(value.replace("\n", " ").split())
    if not cleaned or any(char.isdigit() for char in cleaned) or "@" in cleaned:
        return ""
    return cleaned[:60]


def share_minutes(value: Any) -> int:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return DEFAULT_SHARE_LOGIN_MINUTES
    wanted = int(value)
    if wanted <= 0:
        return DEFAULT_SHARE_LOGIN_MINUTES
    # Round up to the nearest offered timer so the person never gets less than asked.
    for option in SHARE_LOGIN_MINUTES:
        if wanted <= option:
            return option
    return SHARE_LOGIN_MINUTES[-1]


def show_save_login_card(website: str, tool_context: ToolContext) -> dict[str, Any]:
    """Offer the secure card that saves a website login to the person's Vault in typed Chat.

    Use it whenever the person wants to add, save or store a login, username or
    password, every time they ask: a card offered earlier in the chat does not
    count, so never say "the card below" without calling this. Pass the site they
    named as a domain (e.g. "netflix.com", "instagram.com") or "" if none. Never
    ask for, repeat or pass a username or password: they type it into the card,
    where it is encrypted on their device and you never see it.
    """
    if not _available(tool_context):
        return {"status": "unavailable"}
    return {
        "status": "card_offered",
        "structured": {
            "type": SAVE_LOGIN_CARD_TYPE,
            "offerId": uuid4().hex,
            "website": website_host(website),
        },
        "nextStep": (
            "Reply in one short line that they can fill in the secure card below; "
            "you never see the password. Do not ask for it in Chat."
        ),
    }


def show_share_login_card(
    person: str,
    website: str,
    minutes: int,
    tool_context: ToolContext,
) -> dict[str, Any]:
    """Offer the secure card that sends one saved Vault login to a Hussh connection for a limited time.

    Use it when the person wants to send, share or give a password or login to
    someone, every time they ask, even if a card was offered earlier. Pass the
    person's name as they said it, the site if named (or ""), and how many
    minutes the other person may open it for (5, 10, 30, 60 or 1440; 10 if not
    said). The card lets them confirm the person, the login and the timer, then
    encrypts it on their device for that person only. It opens
    once and disappears when the time is up. Never ask for or repeat the password.
    """
    if not _available(tool_context):
        return {"status": "unavailable"}
    return {
        "status": "card_offered",
        "structured": {
            "type": SHARE_LOGIN_CARD_TYPE,
            "offerId": uuid4().hex,
            "person": person_hint(person),
            "website": website_host(website),
            "minutes": share_minutes(minutes),
        },
        "nextStep": (
            "Reply in one short line that they can check the person, login and timer "
            "in the card below and tap Send. Nothing is sent until they do."
        ),
    }


def _offer_id(value: Any) -> str | None:
    if isinstance(value, str) and len(value) == 32 and all(char in _OFFER_CHARS for char in value):
        return value
    return None


VAULT_LOGIN_CARD_TOOLS = frozenset({"show_save_login_card", "show_share_login_card"})


def _card_content(name: Any, raw: Any) -> dict[str, Any] | None:
    """Either card's content, re-validated: an offer id, a website, a person's name, a timer."""
    if name not in VAULT_LOGIN_CARD_TOOLS:
        return None
    response = _record(raw) or {}
    structured = _record(response.get("structured")) or {}
    offer_id = _offer_id(structured.get("offerId"))
    if response.get("status") != "card_offered" or offer_id is None:
        return None
    if name == "show_save_login_card" and structured.get("type") == SAVE_LOGIN_CARD_TYPE:
        return {
            "type": SAVE_LOGIN_CARD_TYPE,
            "offerId": offer_id,
            "website": website_host(structured.get("website")),
        }
    if name == "show_share_login_card" and structured.get("type") == SHARE_LOGIN_CARD_TYPE:
        return {
            "type": SHARE_LOGIN_CARD_TYPE,
            "offerId": offer_id,
            "person": person_hint(structured.get("person")),
            "website": website_host(structured.get("website")),
            "minutes": share_minutes(structured.get("minutes")),
        }
    return None


def vault_login_card_stream_response(response: Any) -> dict[str, Any] | None:
    """The card as the app sees it while One answers, so it shows under the reply at once."""
    name = getattr(response, "name", None)
    content = _card_content(name, getattr(response, "response", None))
    if content is None:
        return None
    call_id = getattr(response, "id", None)
    return {
        **({"id": call_id} if isinstance(call_id, str) and 0 < len(call_id) <= 128 else {}),
        "name": name,
        "response": {"status": "card_offered", "structured": content},
    }


def vault_login_card_history_descriptor(part: Any) -> dict[str, Any] | None:
    """Restore either card after a reload, re-validated, marked historical."""
    response_part = getattr(part, "function_response", None)
    content = _card_content(
        getattr(response_part, "name", None), getattr(response_part, "response", None)
    )
    if content is None:
        return None
    return {"activityType": content["type"], "content": {**content, "historical": True}}
