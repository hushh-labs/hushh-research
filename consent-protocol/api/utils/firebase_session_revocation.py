# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Server-side Firebase refresh-token revocation and cache eviction on logout."""

from __future__ import annotations

import logging

from api.utils import firebase_auth as _firebase_auth
from api.utils.firebase_admin import get_firebase_auth_app

logger = logging.getLogger(__name__)


def evict_revocation_cache_for_uid(uid: str) -> int:
    """Drop cached positive Firebase revocation entries for *uid* immediately."""
    clean_uid = str(uid or "").strip()
    if not clean_uid:
        return 0
    removed = 0
    with _firebase_auth._revocation_state_lock:
        stale_keys = [
            key
            for key, (cached_uid, _expires_at) in _firebase_auth._revocation_positive_cache.items()
            if cached_uid == clean_uid
        ]
        for key in stale_keys:
            _firebase_auth._revocation_positive_cache.pop(key, None)
            removed += 1
    return removed


def revoke_firebase_refresh_tokens_for_uid(uid: str) -> bool:
    """Revoke all Firebase refresh tokens for *uid* and evict local revocation cache."""
    clean_uid = str(uid or "").strip()
    if not clean_uid:
        return False
    evict_revocation_cache_for_uid(clean_uid)
    try:
        firebase_app = get_firebase_auth_app()
        if firebase_app is None:
            return False
        from firebase_admin import auth as firebase_admin_auth

        firebase_admin_auth.revoke_refresh_tokens(clean_uid, app=firebase_app)
        return True
    except Exception as exc:  # noqa: BLE001 - best-effort revocation alongside DB token invalidation
        logger.warning("session.logout.firebase_revoke_skipped error=%s", type(exc).__name__)
        return False
