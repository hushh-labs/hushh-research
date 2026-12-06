"""Deterministic, Antigravity-style multi-account resolution shared across One connectors.

Resolves natural account references ("default", "primary", full email addresses,
domains like "hushh" or "gmail", explicit labels, or "personal" / "work" roles)
against an owner's live connected account inventory without guessing when two or
more connected accounts genuinely match.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Literal

CONSUMER_EMAIL_DOMAINS: frozenset[str] = frozenset(
    {
        "gmail.com",
        "googlemail.com",
        "icloud.com",
        "me.com",
        "mac.com",
        "outlook.com",
        "hotmail.com",
        "live.com",
        "msn.com",
        "yahoo.com",
        "ymail.com",
        "proton.me",
        "protonmail.com",
        "fastmail.com",
        "aol.com",
    }
)

DEFAULT_ALIASES: frozenset[str] = frozenset({"default", "primary", "main"})
PERSONAL_ALIASES: frozenset[str] = frozenset({"personal", "private", "home"})
WORK_ALIASES: frozenset[str] = frozenset({"work", "company", "business", "office", "corporate"})


@dataclass(frozen=True)
class ConnectorAccountResolution:
    status: Literal["matched", "ambiguous", "not_found"]
    account: dict[str, Any] | None = None
    candidates: tuple[dict[str, Any], ...] = ()


def _account_id(item: Mapping[str, Any]) -> str:
    return str(item.get("account_id") or "").strip()


def _account_email(item: Mapping[str, Any]) -> str:
    return str(
        item.get("google_email") or item.get("account_email") or item.get("email") or ""
    ).strip()


def _account_label(item: Mapping[str, Any]) -> str:
    return str(item.get("label") or "").strip()


def _is_connected(item: Mapping[str, Any]) -> bool:
    if "connected" in item:
        return bool(item.get("connected"))
    status = str(item.get("status") or "").strip().lower()
    if status:
        return status in {"connected", "ok", "active"}
    return True


def _email_parts(email: str) -> tuple[str, str, str]:
    cleaned = email.strip().casefold()
    if "@" not in cleaned:
        return "", "", ""
    local, domain = cleaned.split("@", 1)
    host_stem = domain.split(".", 1)[0] if "." in domain else domain
    return local, domain, host_stem


def resolve_default_account(accounts: Sequence[Mapping[str, Any]]) -> dict[str, Any] | None:
    """Return the designated default connected account, or the sole connected account."""
    connected = [
        dict(a) for a in accounts if isinstance(a, Mapping) and _account_id(a) and _is_connected(a)
    ]
    if not connected:
        return None
    for item in connected:
        if _account_id(item) == "default":
            return item
    if len(connected) == 1:
        return connected[0]
    return None


def looks_like_account_hint(reference: str) -> bool:
    """True when a reference is clearly a human email/domain/role hint rather than an opaque ID."""
    cleaned = reference.strip().casefold()
    if not cleaned:
        return False
    return (
        "@" in cleaned
        or "." in cleaned
        or cleaned in DEFAULT_ALIASES
        or cleaned in PERSONAL_ALIASES
        or cleaned in WORK_ALIASES
        or cleaned in {"gmail", "google", "hushh", "hussh"}
    )


def _finalize(matches: list[dict[str, Any]]) -> ConnectorAccountResolution:
    if len(matches) == 1:
        return ConnectorAccountResolution(
            status="matched",
            account=matches[0],
            candidates=(matches[0],),
        )
    if len(matches) > 1:
        return ConnectorAccountResolution(
            status="ambiguous",
            account=None,
            candidates=tuple(matches),
        )
    return ConnectorAccountResolution(status="not_found", account=None, candidates=())


def resolve_connector_account(
    accounts: Sequence[Mapping[str, Any]],
    reference: str | None,
) -> ConnectorAccountResolution:
    """Deterministically resolve an account reference against the owner's connected accounts."""
    raw = str(reference or "").strip()
    if not raw:
        return ConnectorAccountResolution(status="not_found")
    connected = [
        dict(a) for a in accounts if isinstance(a, Mapping) and _account_id(a) and _is_connected(a)
    ]
    if not connected:
        return ConnectorAccountResolution(status="not_found")

    needle = raw.casefold()

    # 1. Exact account_id match (preserves opaque IDs and explicit "default").
    exact_id = [a for a in connected if _account_id(a) == raw]
    if exact_id:
        return _finalize(exact_id)
    ci_id = [a for a in connected if _account_id(a).casefold() == needle]
    if ci_id:
        return _finalize(ci_id)

    # 2. Explicit default/primary/main alias.
    if needle in DEFAULT_ALIASES:
        default_acct = resolve_default_account(connected)
        if default_acct is not None:
            return ConnectorAccountResolution(
                status="matched",
                account=default_acct,
                candidates=(default_acct,),
            )
        return _finalize(connected)

    # 3. Exact email match.
    email_matches = [a for a in connected if _account_email(a).casefold() == needle]
    if email_matches:
        return _finalize(email_matches)

    # 4. Explicit user-chosen label match (e.g. "work", "personal", "studio").
    label_matches = [a for a in connected if _account_label(a).casefold() == needle]
    if label_matches:
        return _finalize(label_matches)

    # 5. Domain, host stem, or local-part match (e.g. "hushh.ai", "hushh", "gmail").
    token_matches: list[dict[str, Any]] = []
    for acct in connected:
        local, domain, host_stem = _email_parts(_account_email(acct))
        if not domain:
            continue
        if needle in {domain, host_stem, local}:
            token_matches.append(acct)
    if token_matches:
        return _finalize(token_matches)

    # 6. Semantic role match ("personal" -> consumer email domains; "work" -> non-consumer domains).
    if needle in PERSONAL_ALIASES:
        personal_matches = [
            a for a in connected if _email_parts(_account_email(a))[1] in CONSUMER_EMAIL_DOMAINS
        ]
        if personal_matches:
            return _finalize(personal_matches)
    if needle in WORK_ALIASES:
        work_matches = [
            a
            for a in connected
            if _email_parts(_account_email(a))[1]
            and _email_parts(_account_email(a))[1] not in CONSUMER_EMAIL_DOMAINS
        ]
        if work_matches:
            return _finalize(work_matches)

    return ConnectorAccountResolution(status="not_found", account=None, candidates=tuple(connected))
