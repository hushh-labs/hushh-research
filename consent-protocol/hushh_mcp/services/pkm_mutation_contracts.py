"""Strict PKM v6 scope descriptors and user-confirmed mutation plans."""

from __future__ import annotations

import hmac
import re
import uuid
from datetime import UTC, datetime, timedelta
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from hushh_mcp.services.domain_contracts import (
    CURRENT_PKM_CONTRACT_VERSION,
    validate_dynamic_top_level_domain,
)

PKM_MUTATION_PLAN_VERSION = 2
PKM_MAX_AFFECTED_SHARING_IDS = 10_000

_HANDLE_PATTERN = r"^(?:s|scope|pending)_[A-Za-z0-9_-]{6,128}$"
_OPAQUE_ID_PATTERN = r"^pkm_[A-Za-z0-9_-]{12,128}$"
_MACHINE_SCOPE_PATTERN = r"^attr\.[a-z][a-z0-9_]*\.[a-z][a-z0-9_.]*\.\*$"
_MACHINE_PROVENANCE_ID_PATTERN = r"^[a-z][a-z0-9_.:-]{0,127}$"
_LOCATION_RUN_ID_PATTERN = r"^run_[a-z0-9]{16,96}$"
_LOCATION_LEASE_ID_PATTERN = r"^loclease_[a-z0-9]{16,96}$"
_LOCATION_DIRECTIVE_ID_PATTERN = r"^locdirective_[a-z0-9]{16,96}$"
_LOCATION_DRAFT_ID_PATTERN = r"^locdraft_[a-z0-9]{16,96}$"
_LOCATION_FINALIZE_AUTHORIZATION_ID_PATTERN = r"^locpkmauth_[a-z0-9]{16,96}$"
_LOCATION_FINALIZE_TOKEN_PATTERN = r"^locpkmtoken_[a-z0-9]{16,96}_[0-9a-f]{64}$"  # noqa: S105
_PKM_MUTATION_COMMIT_NAMESPACE = uuid.uuid5(
    uuid.NAMESPACE_URL,
    "https://hushh.ai/contracts/pkm/domain-mutation/v1",
)


def derive_pkm_mutation_commit_id(*, user_id: str, domain: str, plan_id: str) -> str:
    """Derive the opaque ordinary-mutation receipt used by the atomic RPC."""

    owner = str(user_id or "").strip()
    canonical_domain = validate_dynamic_top_level_domain(domain, allow_internal=True)
    mutation_plan_id = str(plan_id or "").strip()
    if not owner or len(owner) > 256 or re.fullmatch(_OPAQUE_ID_PATTERN, mutation_plan_id) is None:
        raise ValueError("pkm_mutation_commit_binding_invalid")
    return str(
        uuid.uuid5(
            _PKM_MUTATION_COMMIT_NAMESPACE,
            f"{owner}:{canonical_domain}:{mutation_plan_id}",
        )
    )


class LocationPkmFinalizeAuthorizationV1(BaseModel):
    """Opaque server capability for one atomic pre-vault Location PKM write."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    schema_version: Literal["one.location_pkm_finalize_authorization.v1"] = (
        "one.location_pkm_finalize_authorization.v1"
    )
    authorization_id: str = Field(..., pattern=_LOCATION_FINALIZE_AUTHORIZATION_ID_PATTERN)
    token: str = Field(..., pattern=_LOCATION_FINALIZE_TOKEN_PATTERN)
    run_id: str = Field(..., pattern=_LOCATION_RUN_ID_PATTERN)
    run_revision: int = Field(..., ge=1)
    lease_id: str = Field(..., pattern=_LOCATION_LEASE_ID_PATTERN)
    directive_id: str = Field(..., pattern=_LOCATION_DIRECTIVE_ID_PATTERN)
    draft_ref: str = Field(..., pattern=_LOCATION_DRAFT_ID_PATTERN)
    draft_digest: str = Field(..., pattern=r"^[0-9a-f]{64}$")
    expected_commit_id: uuid.UUID
    expires_at: datetime

    @model_validator(mode="after")
    def validate_expiry_timezone(self) -> LocationPkmFinalizeAuthorizationV1:
        if self.expires_at.tzinfo is None:
            raise ValueError("location_finalize_expiry_requires_timezone")
        return self


class LocationRequestedWorkflowAuthorityV1(BaseModel):
    """Non-secret locator; only the atomic writer can verify its live authority."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    command_id: uuid.UUID
    command_step: int = Field(..., ge=0, le=11)
    operation_id: str = Field(..., pattern=r"^[0-9a-f]{64}$")
    workflow_id: Literal["workflow.setup.location"]
    run_id: str = Field(..., pattern=_LOCATION_RUN_ID_PATTERN)


class PkmConfirmationReceiptV2(BaseModel):
    """Owner-authorized receipt for an individual review or enabled auto-save policy."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    version: Literal[2] = 2
    receipt_id: str = Field(..., pattern=_OPAQUE_ID_PATTERN)
    plan_id: str = Field(..., pattern=_OPAQUE_ID_PATTERN)
    confirmed_by_user_id: str = Field(..., min_length=1, max_length=256)
    confirmed_at: datetime
    surface: Literal["chat", "voice", "web", "ios", "android", "import", "system_upgrade"]
    displayed_domain: str = Field(..., min_length=1, max_length=64)
    displayed_scope: str = Field(..., min_length=1, max_length=128)
    sharing_impact_acknowledged: bool = False
    authorization_mode: Literal[
        "owner_confirmed",
        "owner_auto_save_policy",
        "product_default_auto_save_policy",
        "owner_requested_workflow",
        # A refresh from a financial source the owner connected (a Plaid link or
        # an imported statement). The connection is the authority; the receipt
        # never claims the owner reviewed this write.
        "owner_connected_source_sync",
        "owner_source_projection",
        "owner_mail_watch",
        "owner_task_reminder",
    ] = "owner_confirmed"
    connected_source_provider: Literal["plaid", "statement_import"] | None = None
    auto_save_policy_version: Literal[1] | None = None
    auto_save_policy_enabled_at: datetime | None = None
    product_default_effective_at: datetime | None = None
    workflow_authority: LocationRequestedWorkflowAuthorityV1 | None = None

    @model_validator(mode="after")
    def validate_timestamp(self) -> PkmConfirmationReceiptV2:
        confirmed_at = self.confirmed_at
        if confirmed_at.tzinfo is None:
            raise ValueError("confirmation_timestamp_requires_timezone")
        now = datetime.now(UTC)
        normalized = confirmed_at.astimezone(UTC)
        if normalized > now + timedelta(minutes=5):
            raise ValueError("confirmation_timestamp_in_future")
        if normalized < now - timedelta(days=7):
            raise ValueError("confirmation_receipt_expired")
        if self.authorization_mode == "owner_requested_workflow":
            if self.workflow_authority is None or self.sharing_impact_acknowledged:
                raise ValueError("requested_workflow_receipt_invalid")
            if any(
                value is not None
                for value in (
                    self.auto_save_policy_version,
                    self.auto_save_policy_enabled_at,
                    self.product_default_effective_at,
                )
            ):
                raise ValueError("requested_workflow_cannot_include_auto_save_policy")
        elif self.workflow_authority is not None:
            raise ValueError("workflow_authority_requires_requested_workflow")
        if self.authorization_mode in {
            "owner_source_projection",
            "owner_mail_watch",
            "owner_task_reminder",
        }:
            if self.sharing_impact_acknowledged or any(
                value is not None
                for value in (
                    self.connected_source_provider,
                    self.workflow_authority,
                    self.auto_save_policy_version,
                    self.auto_save_policy_enabled_at,
                    self.product_default_effective_at,
                )
            ):
                raise ValueError("source_projection_receipt_invalid")
            return self
        if self.authorization_mode == "owner_connected_source_sync":
            if self.connected_source_provider is None:
                raise ValueError("connected_source_sync_requires_provider")
            if self.sharing_impact_acknowledged:
                raise ValueError("connected_source_sync_cannot_acknowledge_sharing")
            if any(
                value is not None
                for value in (
                    self.auto_save_policy_version,
                    self.auto_save_policy_enabled_at,
                    self.product_default_effective_at,
                )
            ):
                raise ValueError("connected_source_sync_cannot_include_auto_save_policy")
            return self
        if self.connected_source_provider is not None:
            raise ValueError("connected_source_provider_requires_connected_source_sync")
        if self.authorization_mode == "owner_auto_save_policy":
            if self.auto_save_policy_version != 1 or self.auto_save_policy_enabled_at is None:
                raise ValueError("auto_save_policy_receipt_incomplete")
            if self.auto_save_policy_enabled_at.tzinfo is None:
                raise ValueError("auto_save_policy_timestamp_requires_timezone")
            if self.sharing_impact_acknowledged:
                raise ValueError("auto_save_cannot_acknowledge_sharing")
            if self.product_default_effective_at is not None:
                raise ValueError("owner_auto_save_cannot_include_product_default")
        elif self.authorization_mode == "product_default_auto_save_policy":
            if self.auto_save_policy_version != 1 or self.product_default_effective_at is None:
                raise ValueError("product_default_auto_save_receipt_incomplete")
            if self.product_default_effective_at.tzinfo is None:
                raise ValueError("product_default_auto_save_timestamp_requires_timezone")
            if self.auto_save_policy_enabled_at is not None or self.sharing_impact_acknowledged:
                raise ValueError("product_default_auto_save_receipt_invalid")
        elif (
            self.auto_save_policy_version is not None
            or self.auto_save_policy_enabled_at is not None
            or self.product_default_effective_at is not None
        ):
            raise ValueError("owner_confirmation_cannot_include_auto_save_policy")
        return self


class SharingImpactV2(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    active_recipient_count: int = Field(default=0, ge=0, le=10_000)
    recipient_labels: list[str] = Field(default_factory=list, max_length=100)
    enters_next_export_revision: bool = False
    summary: str = Field(default="No active recipients are affected.", min_length=1, max_length=512)


class ScopeDescriptorV2(BaseModel):
    """Redacted, stable scope metadata safe for semantic target resolution."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    scope_handle: str = Field(..., pattern=_HANDLE_PATTERN)
    machine_scope: str = Field(..., pattern=_MACHINE_SCOPE_PATTERN)
    domain_slug: str = Field(..., min_length=1, max_length=64)
    scope_slug: str = Field(..., min_length=1, max_length=128)
    friendly_domain_name: str = Field(..., min_length=1, max_length=128)
    friendly_scope_name: str = Field(..., min_length=1, max_length=128)
    summary: str = Field(..., min_length=1, max_length=512)
    sensitivity: Literal["public", "internal", "confidential", "restricted"] = "confidential"
    sharing_posture: Literal["private", "consent_required"] = "consent_required"
    active_recipient_count: int = Field(default=0, ge=0, le=10_000)
    semantic_contract_version: str = CURRENT_PKM_CONTRACT_VERSION
    current_source_revision: int = Field(default=0, ge=0, le=10_000_000)

    @model_validator(mode="after")
    def validate_scope_identity(self) -> ScopeDescriptorV2:
        domain = validate_dynamic_top_level_domain(self.domain_slug)
        if domain != self.domain_slug:
            raise ValueError("domain_slug_must_be_normalized")
        if not self.machine_scope.startswith(f"attr.{domain}."):
            raise ValueError("machine_scope_domain_mismatch")
        return self


class PkmMutationPlanV2(BaseModel):
    """One reviewable contract for every semantic PKM CRUD operation."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    version: Literal[2] = 2
    plan_id: str = Field(..., pattern=_OPAQUE_ID_PATTERN)
    operation: Literal["create", "update", "move", "merge", "delete"]
    source_scope_handle: str | None = Field(default=None, pattern=_HANDLE_PATTERN)
    target_scope_handle: str | None = Field(default=None, pattern=_HANDLE_PATTERN)
    proposed_domain: str = Field(..., min_length=1, max_length=64)
    proposed_scope: str = Field(..., min_length=1, max_length=128)
    friendly_domain_name: str = Field(..., min_length=1, max_length=128)
    friendly_scope_name: str = Field(..., min_length=1, max_length=128)
    confidence: float = Field(..., ge=0.0, le=1.0)
    explanation: str = Field(..., min_length=1, max_length=1_000)
    affected_grant_ids: list[str] = Field(
        default_factory=list, max_length=PKM_MAX_AFFECTED_SHARING_IDS
    )
    affected_export_ids: list[str] = Field(
        default_factory=list, max_length=PKM_MAX_AFFECTED_SHARING_IDS
    )
    sharing_impact: SharingImpactV2 = Field(default_factory=SharingImpactV2)
    semantic_contract_version: str = CURRENT_PKM_CONTRACT_VERSION
    writer_id: str = Field(default="owner_confirmed_write", pattern=_MACHINE_PROVENANCE_ID_PATTERN)
    structure_agent_id: str = Field(
        default="pkm_structure_agent", pattern=_MACHINE_PROVENANCE_ID_PATTERN
    )
    source_revision: int = Field(default=0, ge=0, le=10_000_000)
    # The vault-write protocol level of the client that built this plan. It
    # rides on the plan because the plan reaches the server whole from every
    # surface (web proxy, iOS and Android plugins). Absent means a client from
    # before the reserved-branch registry; see min_client_version there.
    client_version: str | None = Field(default=None, pattern=r"^\d{1,6}\.\d{1,6}\.\d{1,6}$")
    confirmation_receipt: PkmConfirmationReceiptV2

    @model_validator(mode="after")
    def validate_plan(self) -> PkmMutationPlanV2:
        domain = validate_dynamic_top_level_domain(self.proposed_domain, allow_internal=True)
        if domain != self.proposed_domain:
            raise ValueError("proposed_domain_must_be_normalized")
        if self.confirmation_receipt.plan_id != self.plan_id:
            raise ValueError("confirmation_plan_mismatch")
        if self.confirmation_receipt.displayed_domain != domain:
            raise ValueError("confirmation_domain_mismatch")
        if self.confirmation_receipt.displayed_scope != self.proposed_scope:
            raise ValueError("confirmation_scope_mismatch")
        if self.operation == "create" and not self.target_scope_handle:
            raise ValueError("create_requires_target_scope_handle")
        if self.operation in {"update", "delete", "move", "merge"} and not self.source_scope_handle:
            raise ValueError(f"{self.operation}_requires_source_scope_handle")
        if self.operation in {"update", "move", "merge"} and not self.target_scope_handle:
            raise ValueError(f"{self.operation}_requires_target_scope_handle")
        if self.confirmation_receipt.authorization_mode == "owner_requested_workflow":
            if (
                domain != "location"
                or self.proposed_scope != "saved_places"
                or self.operation not in {"create", "merge"}
                or self.affected_grant_ids
                or self.affected_export_ids
                or self.sharing_impact.active_recipient_count
                or self.sharing_impact.recipient_labels
                or self.sharing_impact.enters_next_export_revision
            ):
                raise ValueError("requested_workflow_requires_private_location_save")
        # Mail may merge verified follow-ups or settle them in the private Tasks collection.
        # Neither writer has authority to share records or claim per-write owner confirmation.
        task_writer = {
            "owner_mail_watch": "one_todo_list_mail_watch",
            "owner_task_reminder": "one_todo_list_task_reminder",
        }.get(self.confirmation_receipt.authorization_mode)
        if task_writer:
            if (
                domain != "one_todos"
                or self.writer_id != task_writer
                or self.operation not in {"update", "merge"}
                or self.confirmation_receipt.surface != "web"
                or self.affected_grant_ids
                or self.affected_export_ids
                or self.sharing_impact.active_recipient_count
                or self.sharing_impact.recipient_labels
                or self.sharing_impact.enters_next_export_revision
            ):
                error = (
                    "mail_watch" if task_writer == "one_todo_list_mail_watch" else "task_reminder"
                )
                raise ValueError(f"{error}_requires_private_task_update")
        if self.confirmation_receipt.authorization_mode == "owner_source_projection":
            if (
                domain != "one_living_sources"
                or self.writer_id != "one_living_memory_source_projection"
                or self.operation not in {"create", "merge", "update"}
                or self.affected_grant_ids
                or self.affected_export_ids
                or self.sharing_impact.active_recipient_count
                or self.sharing_impact.recipient_labels
                or self.sharing_impact.enters_next_export_revision
            ):
                raise ValueError("source_projection_requires_private_inventory")
        if self.confirmation_receipt.authorization_mode == "owner_connected_source_sync":
            if domain != "financial" or self.operation == "delete":
                raise ValueError("connected_source_sync_requires_financial_refresh")
        if self.confirmation_receipt.authorization_mode in {
            "owner_auto_save_policy",
            "product_default_auto_save_policy",
        }:
            if self.operation == "delete":
                raise ValueError("auto_save_delete_not_allowed")
            if self.sharing_impact.active_recipient_count > 0:
                raise ValueError("auto_save_with_active_recipients_not_allowed")
        if (
            self.sharing_impact.active_recipient_count > 0
            and self.confirmation_receipt.authorization_mode != "owner_connected_source_sync"
            and not self.confirmation_receipt.sharing_impact_acknowledged
        ):
            raise ValueError("sharing_impact_acknowledgement_required")
        return self


def validate_mutation_plan_for_write(
    *,
    plan: PkmMutationPlanV2,
    authenticated_user_id: str,
    domain: str,
) -> None:
    """Bind a validated plan to the authenticated owner and write target."""

    canonical_domain = validate_dynamic_top_level_domain(domain, allow_internal=True)
    if plan.confirmation_receipt.confirmed_by_user_id != authenticated_user_id:
        raise ValueError("confirmation_subject_mismatch")
    if plan.proposed_domain != canonical_domain:
        raise ValueError("mutation_plan_domain_mismatch")


def validate_location_finalize_authorization_for_write(
    *,
    authorization: LocationPkmFinalizeAuthorizationV1,
    plan: PkmMutationPlanV2,
    authenticated_user_id: str,
    domain: str,
) -> None:
    """Bind Location's opaque capability to the deterministic PKM mutation."""

    canonical_domain = validate_dynamic_top_level_domain(domain, allow_internal=True)
    if canonical_domain != "location":
        raise ValueError("location_finalize_domain_mismatch")
    if authorization.expires_at.astimezone(UTC) <= datetime.now(UTC):
        raise ValueError("location_finalize_authorization_expired")
    validate_mutation_plan_for_write(
        plan=plan,
        authenticated_user_id=authenticated_user_id,
        domain=canonical_domain,
    )
    workflow = plan.confirmation_receipt.workflow_authority
    if workflow is not None and workflow.run_id != authorization.run_id:
        raise ValueError("requested_workflow_run_mismatch")
    expected_commit_id = derive_pkm_mutation_commit_id(
        user_id=authenticated_user_id,
        domain=canonical_domain,
        plan_id=plan.plan_id,
    )
    if not hmac.compare_digest(str(authorization.expected_commit_id), expected_commit_id):
        raise ValueError("location_finalize_commit_mismatch")
