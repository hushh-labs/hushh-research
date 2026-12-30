# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Frozen wire models, canonical digests, and feature gate for Information Exchange.

This module never handles plaintext private values, raw file keys, or URL-fragment keys.
"""

from __future__ import annotations

import hashlib
import json
import os
from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

INFORMATION_EXCHANGE_FLAG = "INFORMATION_EXCHANGE_UNIFIED_ENABLED"
MAX_PDF_BYTES = 4_194_304  # 4 MiB hard cap per candidate PDF
MAX_EXCERPT_BYTES = 20_480  # 20 KiB hard cap per extracted text excerpt
MAX_READ_CONCURRENCY = 3
MAX_QUERY_LENGTH = 200

ENVELOPE_STATUSES = frozenset({"escrowed", "released", "cancelled", "revoked", "expired", "wiped"})
EXCHANGE_KINDS = ("personal_details", "connected_answer", "document_copy", "secret_item")
COVERAGE_STATUSES = ("matched", "partial", "no_match")
SECRET_SHARE_MODES = ("named_connection", "fragment_link")
SECRET_AUDIT_ACTIONS = ("created", "revealed", "copied", "revoked", "wiped")


class ExchangeError(RuntimeError):
    """Typed domain failure mapped cleanly to safe HTTP status codes."""

    def __init__(self, code: str, *, status: int = 400, detail: str | None = None) -> None:
        super().__init__(detail or code)
        self.code = code
        self.status = status
        self.detail = detail or code


def is_information_exchange_enabled() -> bool:
    """Default enabled on Dev / pod cutover lanes; opt-out via env for dark rollback."""
    raw = os.environ.get(INFORMATION_EXCHANGE_FLAG)
    if raw is None or not raw.strip():
        return True
    return raw.strip().lower() not in {"0", "false", "no", "off"}


def canonical_json(value: Any) -> bytes:
    """Deterministic compact UTF-8 JSON with ASCII keys for cryptographic commitments."""

    def _validate(node: Any) -> None:
        if node is None or type(node) in (str, bool, int):
            return
        if isinstance(node, list):
            for child in node:
                _validate(child)
            return
        if isinstance(node, dict):
            for key, child in node.items():
                if not isinstance(key, str) or not key.isascii():
                    raise ExchangeError("invalid_commitment", status=422)
                _validate(child)
            return
        raise ExchangeError("invalid_commitment", status=422)

    _validate(value)
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode(
        "utf-8"
    )


def canonical_digest(value: Any) -> str:
    """Lowercase SHA-256 hex digest of a canonical JSON payload."""
    return hashlib.sha256(canonical_json(value)).hexdigest()


class StrictExchangeModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class CandidateDocument(StrictExchangeModel):
    file_id: str = Field(min_length=1, max_length=256)
    name: str = Field(min_length=1, max_length=255)
    mime_type: str = Field(min_length=1, max_length=160)
    size_bytes: int = Field(default=0, ge=0, le=MAX_PDF_BYTES)
    modified_time: str | None = Field(default=None, max_length=64)
    source_revision: str | None = Field(default=None, max_length=200)
    source_sha256: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")
    excerpt_text: str | None = Field(default=None, max_length=MAX_EXCERPT_BYTES)
    truncated: bool = False


class MatchedPeriodFile(StrictExchangeModel):
    file_id: str = Field(min_length=1, max_length=256)
    name: str = Field(min_length=1, max_length=255)
    covered_periods: list[str] = Field(default_factory=list, max_length=36)
    relevance_reason: str = Field(default="", max_length=240)
    source_sha256: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")


class CoverageAssessment(StrictExchangeModel):
    coverage_status: Literal["matched", "partial", "no_match"]
    requested_periods: list[str] = Field(default_factory=list, max_length=36)
    covered_periods: list[str] = Field(default_factory=list, max_length=36)
    missing_periods: list[str] = Field(default_factory=list, max_length=36)
    matched_files: list[MatchedPeriodFile] = Field(default_factory=list, max_length=25)
    summary: str = Field(min_length=1, max_length=400)


class PreparationRequest(StrictExchangeModel):
    request_id: str = Field(min_length=4, max_length=128)
    query: str = Field(min_length=2, max_length=MAX_QUERY_LENGTH)
    requested_periods: list[str] = Field(default_factory=list, max_length=24)
    connector: Literal["google_drive"] = "google_drive"
    page_token: str | None = Field(default=None, max_length=1024)
    max_candidates: int = Field(default=10, ge=1, le=25)

    @field_validator("query", mode="before")
    @classmethod
    def trim_query(cls, value: Any) -> Any:
        return value.strip() if isinstance(value, str) else value


class SealedArtifactPayload(StrictExchangeModel):
    artifact_id: str = Field(min_length=4, max_length=128)
    name: str = Field(min_length=1, max_length=255)
    mime_type: str = Field(min_length=1, max_length=160)
    ciphertext_b64: str = Field(min_length=16, max_length=6_000_000)
    iv_b64: str = Field(min_length=12, max_length=64)
    aad_b64: str | None = Field(default=None, max_length=4096)
    ciphertext_sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    source_sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    plaintext_bytes: int = Field(ge=1, le=MAX_PDF_BYTES)


class EnvelopeAllowRequest(StrictExchangeModel):
    request_id: str = Field(min_length=4, max_length=128)
    recipient_user_id: str = Field(min_length=2, max_length=128)
    exchange_kind: Literal["personal_details", "connected_answer", "document_copy", "secret_item"]
    scope: str = Field(min_length=3, max_length=200)
    amount_cents: int = Field(default=0, ge=0, le=500_000)
    currency: Literal["usd"] = "usd"
    expires_in_hours: int = Field(default=168, ge=1, le=8760)
    recipient_key_id: str = Field(min_length=3, max_length=160)
    recipient_key_fingerprint: str = Field(pattern=r"^[0-9a-f]{64}$")
    wrapped_key_b64: str = Field(min_length=16, max_length=4096)
    wrapping_alg: Literal["X25519-AES256-GCM"] = "X25519-AES256-GCM"
    artifacts: list[SealedArtifactPayload] = Field(min_length=1, max_length=25)
    purchase_id: str | None = Field(default=None, max_length=128)
    funding_id: str | None = Field(default=None, max_length=128)
    view_only: bool = False

    @model_validator(mode="after")
    def validate_payment_binding(self) -> EnvelopeAllowRequest:
        if self.amount_cents == 0 and (self.purchase_id or self.funding_id):
            raise ValueError("free release must not carry payment binding")
        if self.amount_cents > 0 and self.amount_cents < 50:
            raise ValueError("paid exchange minimum is 50 cents")
        return self


class SecretShareCreateRequest(StrictExchangeModel):
    share_id: str | None = Field(
        default=None,
        pattern=r"^(?:secsh_[a-f0-9]{16,48}|cs_[A-Za-z0-9_-]{16,48}|shs_[a-f0-9]{16,48})$",
    )
    secret_id: str = Field(pattern=r"^sec_[a-f0-9]{16}$")
    share_mode: Literal["named_connection", "fragment_link"]
    recipient_user_id: str | None = Field(default=None, min_length=2, max_length=128)
    recipient_key_id: str | None = Field(default=None, min_length=3, max_length=160)
    recipient_key_fingerprint: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")
    wrapped_key_b64: str | None = Field(default=None, min_length=16, max_length=4096)
    ciphertext_b64: str = Field(min_length=16, max_length=65_536)
    iv_b64: str = Field(min_length=12, max_length=64)
    aad_b64: str = Field(min_length=4, max_length=2048)
    ciphertext_sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    expires_in_hours: int = Field(default=24, ge=1, le=8760)
    # Person-to-person login shares use short timers; when set it wins over hours.
    expires_in_minutes: int | None = Field(default=None, ge=5, le=525_600)
    max_views: int = Field(default=5, ge=1, le=10000)
    label_hint: str = Field(default="Shared secret", min_length=1, max_length=2048)

    @model_validator(mode="after")
    def validate_mode_fields(self) -> SecretShareCreateRequest:
        if self.share_mode == "named_connection":
            if not (
                self.recipient_user_id
                and self.recipient_key_id
                and self.recipient_key_fingerprint
                and self.wrapped_key_b64
            ):
                raise ValueError("named_connection share requires recipient key envelope")
        else:
            # Fragment-link shares keep the symmetric key strictly in the client-held #k= fragment.
            if self.wrapped_key_b64 is not None:
                raise ValueError("fragment_link share must not upload wrapped key material")
        return self


class SecretShareAuditEntry(StrictExchangeModel):
    seq: int = Field(ge=1)
    share_id: str
    secret_id: str
    action: Literal["created", "revealed", "copied", "revoked", "wiped"]
    actor_user_id: str
    prev_hash: str
    entry_hash: str
    hmac_sig: str
    created_at: datetime
