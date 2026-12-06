"""Curated recipient-encrypted Finance objects, separate from raw PKM scopes."""

from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, StrictBool, StrictInt, model_validator

FINANCE_SHARE_MAX_DURATION_SECONDS = 36_525 * 86_400


class StrictObject(BaseModel):
    model_config = ConfigDict(extra="forbid")


class ProcessingPermission(StrictObject):
    version: Literal[1] = 1
    allowed: StrictBool = False


class FinanceSharePolicy(StrictObject):
    version: Literal[1] = 1
    mode: Literal["snapshot", "ongoing"]
    sections: list[Literal["allocation", "performance", "holdings", "note"]] = Field(
        min_length=1, max_length=4
    )
    selectionHash: str = Field(pattern=r"^[a-f0-9]{64}$")
    showAmounts: StrictBool = False
    model_processing: ProcessingPermission = Field(default_factory=ProcessingPermission)
    durationSeconds: StrictInt | None = Field(ge=60, le=FINANCE_SHARE_MAX_DURATION_SECONDS)

    @model_validator(mode="after")
    def validate_selection(self):
        if len(set(self.sections)) != len(self.sections):
            raise ValueError("duplicate sections")
        if self.mode == "snapshot" and self.durationSeconds is None:
            raise ValueError("snapshot requires expiry")
        return self


class FinanceAdvisorPolicy(StrictObject):
    """The selected source for an eligible advisor: a fixed snapshot or live access, with or without an end date."""

    version: Literal[2]
    purpose: Literal["verified_ria_review"]
    mode: Literal["snapshot", "ongoing"]
    sections: list[Literal["allocation", "performance", "holdings"]] = Field(
        min_length=3, max_length=3
    )
    selectionHash: str = Field(pattern=r"^[a-f0-9]{64}$")
    showAmounts: StrictBool
    model_processing: ProcessingPermission
    durationSeconds: Literal[3600, 86400, 604800] | None

    @model_validator(mode="after")
    def validate_advisor_view(self):
        if set(self.sections) != {"allocation", "performance", "holdings"}:
            raise ValueError("advisor review requires the full portfolio")
        if not self.showAmounts:
            raise ValueError("advisor review requires portfolio amounts")
        if self.model_processing.allowed:
            raise ValueError("advisor review does not grant model processing")
        return self


class FinanceAdvisorSharePolicy(FinanceSharePolicy):
    """The same curated choices as connections, with advisor-verified Always access."""

    version: Literal[3]
    purpose: Literal["verified_ria_share"]

    @model_validator(mode="after")
    def validate_selection(self):
        if len(set(self.sections)) != len(self.sections):
            raise ValueError("duplicate sections")
        return self


class RecipientEnvelope(StrictObject):
    algorithm: Literal["ECDH-P256-AES256-GCM"]
    recipientKeyId: str = Field(min_length=1, max_length=160)
    ciphertext: str = Field(min_length=24, max_length=180000, pattern=r"^[A-Za-z0-9_-]+$")
    iv: str = Field(pattern=r"^[A-Za-z0-9_-]{16}$")
    senderEphemeralPublicKeyJwk: dict

    @model_validator(mode="after")
    def validate_key(self):
        import re

        key = self.senderEphemeralPublicKeyJwk
        if set(key) - {"kty", "crv", "x", "y", "ext", "key_ops"}:
            raise ValueError("unexpected public key field")
        if key.get("kty") != "EC" or key.get("crv") != "P-256":
            raise ValueError("invalid public key")
        if any(not re.fullmatch(r"[A-Za-z0-9_-]{43}", str(key.get(c, ""))) for c in ("x", "y")):
            raise ValueError("invalid public key")
        if key.get("key_ops", []) != [] or key.get("ext", True) is not True:
            raise ValueError("invalid public key")
        return self


class FinanceRecipient(StrictObject):
    grantId: UUID
    personRef: UUID
    envelope: RecipientEnvelope
    ownerEnvelope: RecipientEnvelope
    contentHash: str = Field(pattern=r"^[a-f0-9]{64}$")


class CreateFinanceShare(StrictObject):
    requestId: UUID
    policy: FinanceSharePolicy | FinanceAdvisorPolicy | FinanceAdvisorSharePolicy
    ownerConfig: RecipientEnvelope
    recipients: list[FinanceRecipient] = Field(min_length=1, max_length=20)

    @model_validator(mode="after")
    def unique_recipients(self):
        if len({r.personRef for r in self.recipients}) != len(self.recipients):
            raise ValueError("duplicate recipient")
        if len({r.grantId for r in self.recipients}) != len(self.recipients):
            raise ValueError("duplicate grant")
        return self


class RefreshFinanceShare(StrictObject):
    expectedRevision: StrictInt = Field(ge=1)
    envelope: RecipientEnvelope
    ownerEnvelope: RecipientEnvelope
    contentHash: str = Field(pattern=r"^[a-f0-9]{64}$")


def finance_envelope_context(*, request_id, grant_id, owner, recipient, policy, revision):
    """Stable tuple; client uses precisely the same order and scalar types."""
    import json

    return json.dumps(
        [
            "finance-share-v3:verified_ria_share"
            if policy.get("version", 1) == 3
            else "finance-share-v2:verified_ria_review"
            if policy.get("version", 1) == 2
            else "finance-share-v1",
            str(request_id),
            str(grant_id),
            owner,
            recipient,
            policy["mode"],
            sorted(policy["sections"]),
            policy["selectionHash"],
            policy["showAmounts"],
            policy["model_processing"]["allowed"],
            policy["durationSeconds"],
            revision,
        ],
        separators=(",", ":"),
        ensure_ascii=False,
    )
