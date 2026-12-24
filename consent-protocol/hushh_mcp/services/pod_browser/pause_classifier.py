# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Typed mandatory human owner-takeover pause classification for Sandbox Browser.

Anti-bot and security invariant: CAPTCHA/Turnstile/human-verification gates,
MFA prompts, logins, payments, and irreversible actions MUST pause cleanly for
the authenticated human owner to complete directly inside the live preview.
Nothing in this module solves, bypasses, or circumvents any gate.
"""

from __future__ import annotations

from typing import Literal

PauseReason = Literal[
    "login_required",
    "captcha_challenge",
    "mfa_required",
    "payment_confirmation",
    "irreversible_action",
    "owner_requested",
    "review_required",
]

_CAPTCHA_MARKERS = (
    "captcha",
    "recaptcha",
    "hcaptcha",
    "turnstile",
    "verify you are human",
    "bot check",
    "cloudflare challenge",
    "proof of work",
)
_MFA_MARKERS = (
    "2fa",
    "mfa",
    "two-factor",
    "two factor",
    "one-time",
    "otp",
    "verification code",
    "authenticator",
    "security code",
    "passcode",
)
_PAYMENT_MARKERS = (
    "payment",
    "checkout",
    "place order",
    "credit card",
    "debit card",
    "billing",
    "purchase",
    "pay now",
    "confirm payment",
)
_IRREVERSIBLE_MARKERS = (
    "delete account",
    "permanently delete",
    "wire transfer",
    "submit tax",
    "irreversible",
    "cancel subscription",
    "transfer funds",
)
_LOGIN_MARKERS = (
    "sign in",
    "log in",
    "login",
    "password",
    "authenticate",
    "credential",
)


def classify_pause_reason(
    *,
    phase: str,
    code: str | None = None,
    summary: str | None = None,
    review_purpose: str | None = None,
    control_owner: str | None = None,
) -> PauseReason | None:
    """Return a structured takeover reason when a task awaits human attention."""
    if phase != "needs_owner" and control_owner != "owner":
        return None
    upper_code = str(code or "").upper()
    if upper_code == "BROWSER_AGENT_STANDBY":
        return None  # One holds a finished browser; nothing awaits the person
    hay = f"{summary or ''} {upper_code}".lower()

    if any(tok in hay for tok in _CAPTCHA_MARKERS):
        return "captcha_challenge"
    if any(tok in hay for tok in _MFA_MARKERS):
        return "mfa_required"
    if (
        review_purpose == "credential_fill"
        or "CREDENTIAL" in upper_code
        or "LOGIN" in upper_code
        or any(tok in hay for tok in _LOGIN_MARKERS)
    ):
        return "login_required"
    if any(tok in hay for tok in _PAYMENT_MARKERS):
        return "payment_confirmation"
    if any(tok in hay for tok in _IRREVERSIBLE_MARKERS):
        return "irreversible_action"
    if control_owner == "owner" and upper_code in {
        "",
        "BROWSER_OWNER_TAKEOVER",
        "BROWSER_STARTED_PAUSED",
        "BROWSER_OWNER_PAUSED",
    }:
        return "owner_requested"
    if review_purpose:
        return "review_required"
    return "owner_requested" if control_owner == "owner" else "review_required"
