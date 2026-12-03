# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Authority-bound Gemini Live session resumption for private pods.

Provider session resumption handles can recover prior conversational state, so
private pods (Confidential Sandbox and Google Cloud BYOC) never hand raw
provider handles to browsers or the shared hub. Instead:

1. The pod seals the Vertex handle with AES-256-GCM using a key derived from
   the pod's KMS/lease-protected ``log_key``.
2. Associated Authenticated Data (AAD) cryptographically binds the ciphertext
   to ``(user_id, hushh_id, vault_epoch, consent_generation, model_id,
   object_key)``.
3. Ciphertext is written to the pod's encrypted ``ObjectStore`` (GCS or
   Confidential Sandbox Prefix Gateway) via conditional CAS
   (``put_if_generation``) after checking the pod's erasure fence.
4. Only an opaque HMAC-authenticated reference token (``v1.<id>.<mac>``) ever
   leaves the pod. Any vault lock/rotation, consent revocation, owner mismatch,
   model change, TTL expiry, erasure fence, or ciphertext tamper fails closed
   and returns ``None`` so the reconnect opens a clean fresh session.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import logging
import os
import secrets
import time
from dataclasses import dataclass
from typing import Any

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from hushh_mcp.services.pod_commit_log import ObjectStore
from hushh_mcp.services.pod_object_version import ABSENT

logger = logging.getLogger(__name__)

_REF_VERSION = "v1"
_KEY_PURPOSE = b"hussh-pod-live-resumption-v1"
_MAC_PURPOSE = b"hussh-pod-live-resumption-ref-mac-v1"
_NONCE_BYTES = 12
_OBJECT_PREFIX = "voice/resumption/"
_MAX_HANDLE_CHARS = 4_096
_MAX_BLOB_BYTES = 16_384
DEFAULT_RESUMPTION_TTL_SECONDS = 2 * 60 * 60  # Gemini Live resumption window


@dataclass(frozen=True)
class ResumptionAuthorityContext:
    """Exact owner, vault, consent, and model authority bound to a live handle."""

    user_id: str
    hushh_id: str
    vault_epoch: str
    consent_generation: str
    model_id: str

    def validate(self) -> None:
        if (
            not self.user_id.strip()
            or not self.hushh_id.strip()
            or not self.vault_epoch.strip()
            or not self.consent_generation.strip()
            or not self.model_id.strip()
        ):
            raise ValueError("ResumptionAuthorityContext fields must all be non-empty")

    def aad_bytes(self, object_key: str) -> bytes:
        payload = {
            "consent_generation": self.consent_generation,
            "hushh_id": self.hushh_id,
            "model_id": self.model_id,
            "object_key": object_key,
            "user_id": self.user_id,
            "vault_epoch": self.vault_epoch,
            "version": _REF_VERSION,
        }
        return json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")


def _derive_subkey(master_key: bytes, purpose: bytes) -> bytes:
    if len(master_key) != 32:
        raise ValueError("Pod resumption master key must be 32 bytes")
    return hmac.new(master_key, purpose, hashlib.sha256).digest()


def _b64url(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def _object_key_for_ref(ref_id: str) -> str:
    digest = hashlib.sha256(ref_id.encode("ascii")).hexdigest()
    return f"{_OBJECT_PREFIX}{digest}.bin"


class PodLiveResumptionStore:
    """Encrypted, CAS-protected, authority-bound Live resumption handle store."""

    def __init__(
        self,
        store: ObjectStore,
        master_key: bytes,
        *,
        require_open: Any | None = None,
        ttl_seconds: int = DEFAULT_RESUMPTION_TTL_SECONDS,
    ) -> None:
        self._store = store
        self._aead = AESGCM(_derive_subkey(master_key, _KEY_PURPOSE))
        self._mac_key = _derive_subkey(master_key, _MAC_PURPOSE)
        self._require_open = require_open
        self._ttl_seconds = max(60, int(ttl_seconds))

    def _sign_ref(self, ref_id: str, hushh_id: str) -> str:
        mac = hmac.new(
            self._mac_key,
            f"{_REF_VERSION}:{hushh_id}:{ref_id}".encode("utf-8"),
            hashlib.sha256,
        ).digest()
        return f"{_REF_VERSION}.{ref_id}.{_b64url(mac[:16])}"

    def _verify_ref(self, token: str, hushh_id: str) -> str | None:
        clean = str(token or "").strip()
        parts = clean.split(".")
        if len(parts) != 3 or parts[0] != _REF_VERSION:
            return None
        ref_id = parts[1]
        if not ref_id or len(ref_id) > 64 or not all(c.isalnum() or c in "-_" for c in ref_id):
            return None
        expected = self._sign_ref(ref_id, hushh_id)
        if not hmac.compare_digest(clean, expected):
            return None
        return ref_id

    async def _check_fence(self) -> None:
        if self._require_open is not None:
            await self._require_open()

    async def save_handle(
        self,
        *,
        authority: ResumptionAuthorityContext,
        provider_handle: str,
        existing_ref: str | None = None,
        now: float | None = None,
    ) -> str | None:
        """Seal and persist a Vertex resumption handle via conditional CAS."""
        authority.validate()
        clean_handle = str(provider_handle or "").strip()
        if not clean_handle or len(clean_handle) > _MAX_HANDLE_CHARS:
            return None
        await self._check_fence()

        ref_id = (
            self._verify_ref(existing_ref, authority.hushh_id) if existing_ref else None
        ) or secrets.token_urlsafe(18)
        obj_key = _object_key_for_ref(ref_id)
        issued_at = float(time.time() if now is None else now)
        plaintext = json.dumps(
            {
                "handle": clean_handle,
                "issued_at": issued_at,
                "expires_at": issued_at + self._ttl_seconds,
            },
            separators=(",", ":"),
        ).encode("utf-8")
        nonce = os.urandom(_NONCE_BYTES)
        ciphertext = nonce + self._aead.encrypt(nonce, plaintext, authority.aad_bytes(obj_key))

        # Conditional CAS prevents concurrent reconnects from silently clobbering
        # each other's sealed handle.
        for _ in range(3):
            _, current_ver = await self._store.get_with_generation(obj_key)
            written = await self._store.put_if_generation(obj_key, ciphertext, current_ver)
            if written is not None:
                return self._sign_ref(ref_id, authority.hushh_id)
        logger.warning("pod_live_resumption_cas_conflict")
        return None

    async def load_handle(
        self,
        *,
        authority: ResumptionAuthorityContext,
        resume_ref: str | None,
        now: float | None = None,
    ) -> str | None:
        """Load and verify a sealed Vertex resumption handle; fail closed to None."""
        if not resume_ref:
            return None
        try:
            authority.validate()
            await self._check_fence()
        except Exception:  # noqa: BLE001 - fail closed on fence or malformed authority
            return None

        ref_id = self._verify_ref(resume_ref, authority.hushh_id)
        if ref_id is None:
            return None
        blob_path = _object_key_for_ref(ref_id)
        try:
            raw, ver = await self._store.get_bounded_with_generation(
                blob_path, max_bytes=_MAX_BLOB_BYTES
            )
        except Exception:  # noqa: BLE001 - storage denial or oversize fails closed
            logger.warning("pod_live_resumption_read_failed")
            return None
        if raw is None or ver is ABSENT or len(raw) <= _NONCE_BYTES + 16:
            return None

        nonce, ct = raw[:_NONCE_BYTES], raw[_NONCE_BYTES:]
        try:
            plaintext = self._aead.decrypt(nonce, ct, authority.aad_bytes(blob_path))
            payload = json.loads(plaintext.decode("utf-8"))
        except (InvalidTag, ValueError, TypeError):
            logger.info("pod_live_resumption_authority_or_integrity_rejected")
            return None

        if not isinstance(payload, dict):
            return None
        expires_at = payload.get("expires_at")
        handle = str(payload.get("handle") or "").strip()
        current_ts = float(time.time() if now is None else now)
        if (
            not isinstance(expires_at, (int, float))
            or current_ts >= float(expires_at)
            or not handle
            or len(handle) > _MAX_HANDLE_CHARS
        ):
            return None
        return handle

    async def revoke_handle(
        self,
        *,
        hushh_id: str,
        resume_ref: str | None,
    ) -> bool:
        """Delete a sealed resumption handle immediately (vault lock / Forget)."""
        if not resume_ref:
            return False
        ref_id = self._verify_ref(resume_ref, hushh_id)
        if ref_id is None:
            return False
        return bool(await self._store.delete(_object_key_for_ref(ref_id)))
