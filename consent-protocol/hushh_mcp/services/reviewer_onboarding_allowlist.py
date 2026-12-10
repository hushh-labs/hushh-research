"""Fail-closed backend allowlist for OAuth verification and CASA audit onboarding.

When configured via Secret Manager (`HUSHH_REVIEWER_ONBOARDING_ALLOWLIST_JSON`),
verified Google Sign-In reviewer/auditor accounts automatically bind their
assigned synthetic test phone number (`+1[2-9]XX55501XX`) in
`actor_identity_cache` so external reviewers never hit `/register-phone` SMS
OTP while keeping every normal user and every backend `phone_verified` gate
strictly enforced.
"""

from __future__ import annotations

import json
import os
import re
import time
from dataclasses import dataclass
from typing import Any

from hushh_mcp.services.phone_test_transport import SYNTHETIC_PHONE_PATTERN

CONFIG_ENV = "HUSHH_REVIEWER_ONBOARDING_ALLOWLIST_JSON"
ENABLED_ENV = "HUSHH_REVIEWER_ONBOARDING_ALLOWLIST_ENABLED"
MAX_CONFIG_BYTES = 4096
MAX_ENTRIES = 10
MAX_TTL_SECONDS = 90 * 86400
_EMAIL_PATTERN = re.compile(r"^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$")


@dataclass(frozen=True, repr=False)
class ReviewerOnboardingAllowlist:
    expires_at: int
    entries: dict[str, str]

    def resolve_email(self, email: str) -> str | None:
        normalized = str(email or "").strip().lower()
        if not normalized:
            return None
        return self.entries.get(normalized)


def _load_allowlist(*, now: int | None = None) -> ReviewerOnboardingAllowlist | None:
    kill_switch = str(os.getenv(ENABLED_ENV) or "").strip().lower()
    if kill_switch in {"0", "false", "no", "off"}:
        return None
    raw = os.getenv(CONFIG_ENV, "")
    if not raw or len(raw.encode("utf-8")) > MAX_CONFIG_BYTES:
        return None
    try:
        payload = json.loads(raw)
    except (ValueError, TypeError):
        return None
    if not isinstance(payload, dict) or set(payload) != {"enabled", "expires_at", "entries"}:
        return None
    if payload["enabled"] is not True:
        return None
    expires_at = payload["expires_at"]
    if type(expires_at) is not int:
        return None
    current_time = int(time.time()) if now is None else int(now)
    if expires_at <= current_time or (expires_at - current_time) > MAX_TTL_SECONDS:
        return None
    raw_entries = payload["entries"]
    if not isinstance(raw_entries, dict) or not (1 <= len(raw_entries) <= MAX_ENTRIES):
        return None

    parsed: dict[str, str] = {}
    seen_phones: set[str] = set()
    for raw_email, raw_phone in raw_entries.items():
        if not isinstance(raw_email, str) or not isinstance(raw_phone, str):
            return None
        email = raw_email.strip().lower()
        phone = raw_phone.strip()
        if not _EMAIL_PATTERN.fullmatch(email):
            return None
        if not SYNTHETIC_PHONE_PATTERN.fullmatch(phone):
            return None
        if email in parsed or phone in seen_phones:
            return None
        parsed[email] = phone
        seen_phones.add(phone)

    return ReviewerOnboardingAllowlist(expires_at=expires_at, entries=parsed)


def _has_verified_google_provider(user_record: Any) -> bool:
    providers = getattr(user_record, "provider_data", None) or ()
    for item in providers:
        provider_id = getattr(item, "provider_id", None)
        if isinstance(provider_id, str) and provider_id.strip().lower() == "google.com":
            return True
    return False


def resolve_allowlisted_reviewer_phone(
    user_record: Any,
    *,
    email: str | None = None,
    now: int | None = None,
) -> str | None:
    """Return assigned synthetic phone iff verified Google reviewer is allowlisted."""
    if user_record is None or getattr(user_record, "disabled", False) is True:
        return None
    if getattr(user_record, "email_verified", False) is not True:
        return None
    if not _has_verified_google_provider(user_record):
        return None
    allowlist = _load_allowlist(now=now)
    if allowlist is None:
        return None
    candidate_email = email if email is not None else getattr(user_record, "email", None)
    return allowlist.resolve_email(str(candidate_email or ""))
