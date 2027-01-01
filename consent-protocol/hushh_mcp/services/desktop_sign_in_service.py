"""One-time browser approval for the desktop app's sign-in.

The approval is a first-party, PKCE-bound one-time code, which is what
``trusted_device_authorizations`` already stores: hashed, consumed in one
statement and erased with the account. The ``dsc_`` prefix keeps the two code
purposes apart, because a trusted-device exchange accepts only ``tdc_`` codes.
No device is registered and no device key is involved.
"""

from __future__ import annotations

import secrets
from dataclasses import dataclass

from hushh_mcp.services.trusted_device_service import (
    PostgresTrustedDeviceStore,
    TrustedDeviceStore,
    _now_ms,
    _pkce_digest,
    _secret_hash,
)

DESKTOP_SESSION_CLAIM = "desktop_session"
_APPROVAL_TTL_MS = 2 * 60 * 1000


@dataclass(frozen=True)
class DesktopApproval:
    user_id: str
    approved_at: int


class DesktopSignInService:
    """Synchronous; routes run calls in a worker thread."""

    def __init__(self, store: TrustedDeviceStore | None = None) -> None:
        self._store = store or PostgresTrustedDeviceStore()

    def approve(self, *, user_id: str, code_challenge: str) -> tuple[str, int]:
        """Return the one-time code and when it expires. Only its hash is stored."""
        code = f"dsc_{secrets.token_urlsafe(32)}"
        now = _now_ms()
        expires_at = now + _APPROVAL_TTL_MS
        self._store.insert_authorization(
            {
                "authorization_id": f"dsa_{secrets.token_urlsafe(24)}",
                "device_id": f"dsk_{secrets.token_urlsafe(24)}",
                "user_id": user_id,
                "code_hash": _secret_hash(code),
                "redirect_uri": "",
                "code_challenge": code_challenge,
                "device_public_key": "",
                "device_name": "One desktop app",
                "platform": "desktop",
                "created_at": now,
                "expires_at": expires_at,
            }
        )
        self._store.audit(
            user_id=user_id, device_id=None, event_type="desktop_sign_in_approved", created_at=now
        )
        return code, expires_at

    def exchange(self, *, code: str, code_verifier: str) -> DesktopApproval | None:
        """Consume the code once. A wrong verifier leaves it unused."""
        now = _now_ms()
        row = self._store.consume_authorization(
            code_hash=_secret_hash(code),
            code_challenge=_pkce_digest(code_verifier),
            now_ms=now,
        )
        if row is None:
            return None
        self._store.audit(
            user_id=row["user_id"],
            device_id=None,
            event_type="desktop_sign_in_exchanged",
            created_at=now,
        )
        return DesktopApproval(user_id=row["user_id"], approved_at=int(row["created_at"]))
