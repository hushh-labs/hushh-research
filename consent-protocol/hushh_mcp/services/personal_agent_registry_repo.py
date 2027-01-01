"""DB-backed registry for per-user personal agents.

Thin async CRUD over ``personal_agent_registry`` and its retained
``personal_agent_deletion_tombstones`` (migration 900), mirroring the Supabase
access pattern used by ``ConsentDBService``. The client is injectable so the
whole repo is hermetically testable with a fake; in production it resolves the
shared ``db.db_client.get_db()`` client lazily.

This is the concrete adapter behind the registry Protocol that
``PersonalAgentProvisioningService`` orchestrates. It stores only the opaque
HusshID, the HMAC phone hash, the pod's PUBLIC key, version pins, and status,
never the raw phone number and never a private key.
"""

from __future__ import annotations

import asyncio
import json
import re
import uuid
from copy import deepcopy
from datetime import datetime, timezone
from typing import Any, Optional

from db.db_client import get_db
from hushh_mcp.services import personal_agent_direct_admission as direct_admission
from hushh_mcp.services.compute_backend import (
    is_known_pod_target,
    is_owner_cloud_target,
)
from hushh_mcp.services.placement_observation import read_placement_row
from hushh_mcp.services.provision_attempt import ProvisionReconciliationRequired
from hushh_mcp.services.puppy_placement import puppy_placement_bind

from . import upgrade_host_binding as _binding
from .personal_agent_registry_hosted_files import HostedFilesRegistryMixin

_UPGRADE_HOST_METADATA_KEYS = _binding._UPGRADE_HOST_METADATA_KEYS
_UPGRADE_HOST_BINDING_REGISTRY_KEYS = _binding._UPGRADE_HOST_BINDING_REGISTRY_KEYS
_UPGRADE_HOST_BINDING_METADATA_KEYS = _binding._UPGRADE_HOST_BINDING_METADATA_KEYS

_REGISTRY = "personal_agent_registry"
_TOMBSTONES = "personal_agent_deletion_tombstones"


# Statuses that mean this row is holding, or is in the act of standing up, a real
# host. ``provisioning`` is counted deliberately: provision() records that status
# before the backend call and leaves it there while the host is created, so a row
# mid-flight may already own a billable service. ``connecting`` is counted for the
# stronger reason that the host demonstrably EXISTS by then -- the backend returned
# a handle and the row is waiting only on the pod to register its public key. A
# pod parked in ``connecting`` is fully billable, so omitting it here would let the
# fleet grow past PERSONAL_AGENT_MAX_PODS without the cap ever noticing.
# Over-counting is the safe direction for a cost ceiling; under-counting spends money.
#: Rows that HOLD (or are standing up) billable compute. This answers the cost
#: question -- "does this person occupy a slot in the fleet" -- and `migrating`
#: belongs here because a migration briefly holds TWO hosts, and under-counting a
#: cost ceiling spends money.
_ACTIVE_POD_STATUSES = ("provisioning", "connecting", "provisioned", "migrating", "suspended")

#: Rows whose SILENCE the liveness sweep is entitled to judge. Deliberately not
#: the same tuple: one list was answering two different questions, and the answers
#: diverge at exactly one status. A migrating pod is frozen on purpose, so probing
#: it would read a deliberate silence as a fault, wake a pod mid-export, and bill
#: a cold start for the privilege.
_LIVENESS_CANDIDATE_STATUSES = ("provisioning", "connecting", "provisioned")
# States a row should have LEFT. `provisioning` is the fire-and-forget task that
# died mid-flight; `provisioning_failed` recorded its own defeat. `connecting` is
# excluded on purpose -- see fetch_stalled_agents.
#
# This said `"failed"`, and NOTHING has ever written that string. The service writes
# `"provisioning_failed"` (personal_agent_provisioning_service, two sites). So the
# retry sweep has never once retried a failed pod, and could not have: it queried for
# a status that does not exist in the table.
#
# Nothing reported it because a sweep that finds nothing and a sweep looking for the
# wrong string produce identical logs -- `personal_agent_reconcile.pass stalled=0`
# either way. The only way to see it was to compare this tuple against the writers,
# which is exactly what the guard beside it now does on every run.
_STALLED_POD_STATUSES = ("provisioning", "provisioning_failed")

# Failure code written by mark_provisioning_failed when a 'connecting' row blew its
# handshake deadline, and read back by the reconcile sweep's retry gate: a heal
# re-provisions to the SAME digest the dead pod already runs, so auto-retry would
# converge on the same dead boot and flap the owner's surface connecting<->failed.
REASON_HANDSHAKE_TIMEOUT = "handshake_timeout"

_UPGRADE_APPROVAL_VERSION = 1
_UPGRADE_APPROVAL_TERMINAL_STATUSES = ("succeeded", "failed")
_UPGRADE_APPROVAL_ACTIVE_STATUSES = ("approved", "scheduled", "updating")
_UPGRADE_APPROVAL_UNRESOLVED_STATUSES = ("blocked",)
_IMMUTABLE_IMAGE_RE = re.compile(r"^.+@sha256:[0-9a-fA-F]{64}$")


def _validate_upgrade_approval(approval: object, *, user_id: str) -> dict[str, Any]:
    """Validate the durable owner-operation envelope before its SQL write."""
    if not isinstance(approval, dict):
        raise ValueError("upgrade approval must be an object")
    if type(approval.get("version")) is not int or approval["version"] not in {
        _UPGRADE_APPROVAL_VERSION,
        2,
    }:
        raise ValueError("unsupported upgrade approval version")
    if approval["version"] == 2 and approval.get("capability") != "browser":
        raise ValueError("unsupported upgrade approval version")
    required = (
        "releaseId",
        "operationId",
        "idempotencyKey",
        "ownerId",
        "hushhId",
        "podIncarnation",
        "targetImage",
    )
    if any(not isinstance(approval.get(key), str) or not approval[key].strip() for key in required):
        raise ValueError("upgrade approval is missing its authority binding")
    if approval["ownerId"].strip() != str(user_id).strip():
        raise ValueError("upgrade approval owner does not match the registry owner")
    if approval["podIncarnation"].strip().lower() == "unknown":
        raise ValueError("upgrade approval requires a verified pod incarnation")
    if not _IMMUTABLE_IMAGE_RE.fullmatch(approval["targetImage"].strip()):
        raise ValueError("upgrade approval requires an immutable image digest")
    from hushh_mcp.services.pod_update_identity import (
        approved_browser_plan,
        approved_files_plan,
        release_identity,
    )

    capability = approved_files_plan(approval)
    browser = approved_browser_plan(approval)
    expected_release = release_identity(
        approval["hushhId"],
        approval["podIncarnation"],
        approval["targetImage"],
        capability_digest=capability.digest if capability else None,
        browser_digest=browser.digest if browser else None,
    )
    if approval["releaseId"].strip() != expected_release:
        raise ValueError("upgrade approval release is not bound to its image and incarnation")
    if approval.get("status") not in {
        *_UPGRADE_APPROVAL_ACTIVE_STATUSES,
        *_UPGRADE_APPROVAL_UNRESOLVED_STATUSES,
        *_UPGRADE_APPROVAL_TERMINAL_STATUSES,
    }:
        raise ValueError("upgrade approval has an unknown operation state")
    normalized = dict(approval)
    for key in required:
        normalized[key] = approval[key].strip()
    return normalized


def registry_host_snapshot(row: Optional[dict]) -> Optional[dict]:
    """Copy the registry fields whose host/authority an external probe observes.

    This is optimistic observation fencing, not a compute-incarnation lease.
    Keep comparisons and the conditional writer on the same field contract.
    """
    if row is None:
        return None
    return deepcopy(
        {
            key: row.get(key)
            for key in (
                "user_id",
                "hushh_id",
                "status",
                "updated_at",
                "backend",
                "external_agent_id",
                "a2a_route",
                "backend_metadata",
                "billing_space_id",
                "deployment_target",
                "model_credential_mode",
                "user_cloud_project",
                "user_cloud_tenant_id",
                "user_cloud_subscription_id",
                "user_cloud_resource_group",
                "user_cloud_region",
                "user_cloud_bootstrap_sa",
                "user_cloud_authorized_at",
            )
        }
    )


def upgrade_host_snapshot(row: Optional[dict]) -> Optional[dict]:
    return _binding.upgrade_host_snapshot(row, registry_snapshot=registry_host_snapshot)


def _upgrade_snapshot_params(snapshot: dict, *, publishing: bool = False) -> dict:
    """Bind observations as values; registry/metadata keys never become SQL.

    Timestamps retain their typed comparisons, and full metadata stays separate
    so a SQL NULL cannot match a stored JSON null. Publication tolerates heartbeat
    changes while retaining the exact host/custody projection.
    """
    registry = {
        key: value
        for key, value in snapshot.items()
        if key
        not in {"updated_at", "user_cloud_authorized_at", "backend_metadata", "host_metadata"}
    }
    return {
        "observed_registry": json.dumps(registry),
        "observed_host_metadata": json.dumps(snapshot["host_metadata"]),
        "observed_updated_at": snapshot["updated_at"],
        "observed_user_cloud_authorized_at": snapshot["user_cloud_authorized_at"],
        "observed_backend_metadata": (
            json.dumps(snapshot["backend_metadata"])
            if snapshot["backend_metadata"] is not None
            else None
        ),
        "publishing": publishing,
    }


def upgrade_host_binding_json(snapshot: dict) -> str:
    return _binding.upgrade_host_binding_json(snapshot, dump_json=json.dumps)


def upgrade_lease_host_binding_matches(row: dict) -> bool:
    return _binding.upgrade_lease_host_binding_matches(
        row,
        snapshot_for_row=upgrade_host_snapshot,
        binding_json=upgrade_host_binding_json,
        load_json=json.loads,
    )


class PersonalAgentRegistryRepo(HostedFilesRegistryMixin):
    """CRUD over the personal-agent registry and deletion tombstones."""

    def __init__(self, client: Any = None) -> None:
        self._client = client

    def _db(self) -> Any:
        return self._client if self._client is not None else get_db()

    async def claim_provision(self, *, observed: Optional[dict], intent: dict) -> dict:
        """Reserve one durable attempt before any substrate or host operation.

        A refusal or lost acknowledgement must not reach a provider. This does
        not rediscover or take over an uncertain attempt, even after a restart.
        """
        owner = str(intent.get("user_id") or "")
        retained = ((observed or {}).get("backend_metadata") or {}).get("provisionAttempt") or {}
        resuming = bool(retained.get("hostedAdmission"))
        attempt = str(retained.get("attemptId")) if resuming else uuid.uuid4().hex
        managed_target = is_known_pod_target(
            intent.get("deployment_target")
        ) and not is_owner_cloud_target(intent.get("deployment_target"))
        claim_function = (
            "claim_hosted_pod_pilot_provision"
            if managed_target
            else "claim_personal_agent_provision"
        )
        try:
            if managed_target:
                from hushh_mcp.services.hosted_dev_pilot_extension import (
                    claim_extension_provision,
                    matches_extension_intent,
                )

                if matches_extension_intent(intent, observed=observed):
                    ext_reservation = await claim_extension_provision(
                        self._db(), observed=observed, intent=intent, attempt_id=attempt
                    )
                    if (
                        not isinstance(ext_reservation, dict)
                        or ext_reservation.get("ownerId") != owner
                        or ext_reservation.get("attemptId") != attempt
                        or ext_reservation.get("intent") != intent
                    ):
                        raise ValueError("unacknowledged provision reservation")
                    return ext_reservation
            result = await asyncio.to_thread(
                self._db().execute_raw,
                f"SELECT public.{claim_function}(:owner,:attempt,"
                "CAST(:observed AS jsonb),CAST(:intent AS jsonb)) AS reservation",
                {
                    "owner": owner,
                    "attempt": attempt,
                    "observed": json.dumps(observed, default=str),
                    "intent": json.dumps(intent),
                },
            )
            reservation = result.data[0]["reservation"] if result.data else None
            if (
                not isinstance(reservation, dict)
                or reservation.get("ownerId") != owner
                or reservation.get("attemptId") != attempt
                or reservation.get("phase")
                not in (
                    {"reserved", "substrate", "host_requested", "host_acknowledged", "connecting"}
                    if resuming
                    else {"reserved"}
                )
                or reservation.get("intent") != intent
            ):
                raise ValueError("unacknowledged provision reservation")
            return reservation
        except Exception:
            if resuming:
                raise ProvisionReconciliationRequired(
                    "retained provision requires reconciliation"
                ) from None
            raise RuntimeError("personal agent provision admission unavailable") from None

    async def hosted_upgrade_current(
        self,
        *,
        owner_id: str,
        lease: str,
        observed: dict,
        work: bool = True,
        join_on_cancel: bool = False,
    ) -> bool:
        return await self._hosted_journal().upgrade_current(
            owner_id=owner_id,
            lease=lease,
            observed=observed,
            work=work,
            join_on_cancel=join_on_cancel,
        )

    async def hosted_cleanup_current(self, *, owner_id: str, reservation: dict) -> bool:
        return await self._hosted_journal().cleanup_current(
            owner_id=owner_id, reservation=reservation
        )

    async def hosted_retained_current(self, *, owner_id: str, observed: dict) -> bool:
        return await self._hosted_journal().retained_current(owner_id=owner_id, observed=observed)

    async def hosted_admission_current(
        self,
        *,
        owner_id: str,
        attempt_id: str,
        admission: dict,
        project_observation: dict | None = None,
    ) -> bool:
        """Re-read pilot authority before a provider call; never hold SQL across it."""
        return await self._hosted_journal().current(
            owner_id=owner_id,
            attempt_id=attempt_id,
            admission=admission,
            project_observation=project_observation,
        )

    async def hosted_execution_current(
        self,
        *,
        purpose: str,
        owner_id: str,
        attempt_id: str,
        admission: dict,
        project_observation: dict | None = None,
    ) -> bool:
        return await self._hosted_journal().current(
            purpose=purpose,
            owner_id=owner_id,
            attempt_id=attempt_id,
            admission=admission,
            project_observation=project_observation,
        )

    async def publish_hosted_bootstrap_checkpoint(
        self, *, owner_id: str, attempt_id: str, checkpoint: dict[str, Any]
    ) -> bool:
        """CAS one bootstrap intent/result in the existing retained attempt."""
        return await self._hosted_journal().publish(
            kind="bootstrap", owner_id=owner_id, attempt_id=attempt_id, checkpoint=checkpoint
        )

    def _hosted_journal(self) -> Any:
        from hushh_mcp.services.hosted_pod_journal import HostedPodJournal

        return HostedPodJournal(self._db())

    async def publish_provision(
        self,
        *,
        user_id: str,
        attempt_id: str,
        expected_phase: str,
        next_phase: str,
        evidence: dict,
    ) -> bool:
        """Retain exact-attempt evidence without overwriting heartbeat metadata."""
        result = await asyncio.to_thread(
            self._db().execute_raw,
            "SELECT public.publish_personal_agent_provision(:owner,:attempt,:expected,"
            ":next,CAST(:evidence AS jsonb)) AS published",
            {
                "owner": user_id,
                "attempt": attempt_id,
                "expected": expected_phase,
                "next": next_phase,
                "evidence": json.dumps(evidence),
            },
        )
        published = bool(result.data and result.data[0].get("published") is True)
        if not published and (expected_phase, next_phase) in {
            ("reserved", "substrate"),
            ("host_requested", "host_acknowledged"),
            ("host_requested", "host_requested"),
        }:
            await asyncio.to_thread(
                self._db().execute_raw,
                "SELECT public.retain_personal_agent_provision_ack(:owner,CAST(:receipt AS jsonb))",
                {
                    "owner": user_id,
                    "receipt": json.dumps(
                        {
                            "version": 1,
                            "ownerId": user_id,
                            "attemptId": attempt_id,
                            "expectedPhase": expected_phase,
                            "nextPhase": next_phase,
                            "evidence": evidence,
                        }
                    ),
                },
            )
        # Retention is not permission to continue ordinary provisioning.
        return published

    async def notification_checkpoint_admission_ready(self) -> bool:
        """Missing or unavailable notification schema cannot authorize a provider write."""
        try:
            result = await asyncio.to_thread(
                self._db().execute_raw,
                "SELECT public.notification_checkpoint_admission_ready() "
                "AND public.operator_notification_custody_ready() AS ready",
                {},
            )
            return bool(result.data and result.data[0].get("ready") is True)
        except Exception:
            return False

    async def publish_notification_checkpoint(
        self,
        *,
        user_id: str,
        kind: str,
        attempt_id: str,
        operation_id: str,
        expected_generation: int,
        checkpoint: dict,
    ) -> dict | None:
        """CAS the existing owner operation; a late receipt never resumes execution."""
        result = await asyncio.to_thread(
            self._db().execute_raw,
            "SELECT public.publish_personal_agent_notification_checkpoint("
            ":owner,:kind,:attempt,:operation,:generation,CAST(:checkpoint AS jsonb)) AS admitted",
            {
                "owner": user_id,
                "kind": kind,
                "attempt": attempt_id,
                "operation": operation_id,
                "generation": expected_generation,
                "checkpoint": json.dumps(checkpoint),
            },
        )
        admitted = result.data[0].get("admitted") if result.data else None
        return admitted if isinstance(admitted, dict) else None

    async def effective_erasure_substrate_inventory(self, *, reservation: dict) -> dict | None:
        """Read the same qualified inventory the guarded retention function derives."""
        result = await asyncio.to_thread(
            self._db().execute_raw,
            "SELECT public.effective_erasure_substrate_inventory(CAST(:reservation AS jsonb)) AS inventory",
            {"reservation": json.dumps(reservation)},
        )
        inventory = result.data[0].get("inventory") if result.data else None
        return inventory if isinstance(inventory, dict) else None

    async def retain_erasure_upgrade_ack(
        self, *, user_id: str, lease: str, receipt: dict, join_on_cancel: bool = False
    ) -> bool:
        """Append late provider evidence without reopening the reserved owner."""
        from hushh_mcp.services.pod_files.managed_worker import database_thread

        response = await database_thread(
            self._db().execute_raw,
            "SELECT public.retain_erasure_upgrade_ack(:owner, :lease, CAST(:receipt AS jsonb)) AS retained",
            {"owner": user_id, "lease": lease, "receipt": json.dumps(receipt)},
            join_on_cancel=join_on_cancel,
        )
        return bool(response.data and response.data[0].get("retained") is True)

    async def retain_erasure_files_upgrade_observation(
        self, *, user_id: str, lease: str, observation: dict, join_on_cancel: bool = False
    ) -> bool:
        """Preserve the last Files result without reopening the reserved owner."""
        from hushh_mcp.services.pod_files.managed_worker import database_thread

        response = await database_thread(
            self._db().execute_raw,
            "SELECT public.retain_erasure_files_upgrade_observation(:owner,:lease,CAST(:receipt AS jsonb)) AS retained",
            {"owner": user_id, "lease": lease, "receipt": json.dumps(observation)},
            join_on_cancel=join_on_cancel,
        )
        return bool(response.data and response.data[0].get("retained") is True)

    async def files_upgrade_admission_ready(self, *, join_on_cancel: bool = False) -> bool:
        from hushh_mcp.services.pod_files.managed_worker import database_thread

        available = await database_thread(
            self._db().execute_raw,
            "SELECT to_regprocedure('public.files_upgrade_admission_ready()') IS NOT NULL AS ready",
            {},
            join_on_cancel=join_on_cancel,
        )
        if not (available.data and available.data[0].get("ready") is True):
            return False
        result = await database_thread(
            self._db().execute_raw,
            "SELECT public.files_upgrade_admission_ready() AS ready",
            {},
            join_on_cancel=join_on_cancel,
        )
        return bool(result.data and result.data[0].get("ready") is True)

    async def files_capability_admission_ready(self, version: int) -> bool:
        from hushh_mcp.services.pod_files.capability_contract import provider_schema_ready

        return await provider_schema_ready(self._db(), version)

    async def retain_erasure_memory_binding(
        self, *, user_id: str, reservation: dict, receipt: dict
    ) -> bool:
        """Append immutable pod coordinates under the same reserved owner attempt."""
        response = await asyncio.to_thread(
            self._db().execute_raw,
            "SELECT public.retain_erasure_memory_binding(:owner, :attempt, "
            "CAST(:expected AS jsonb), CAST(:receipt AS jsonb)) AS retained",
            {
                "owner": user_id,
                "attempt": reservation["attemptId"],
                "expected": json.dumps(reservation),
                "receipt": json.dumps(receipt),
            },
        )
        return bool(response.data and response.data[0].get("retained") is True)

    async def retain_erasure_memory_deletion(
        self, *, user_id: str, reservation: dict, receipt: dict
    ) -> bool:
        """Retain provider completion without releasing compute or owner authority."""
        response = await asyncio.to_thread(
            self._db().execute_raw,
            "SELECT public.retain_erasure_memory_deletion(:owner, :attempt, "
            "CAST(:expected AS jsonb), CAST(:receipt AS jsonb)) AS retained",
            {
                "owner": user_id,
                "attempt": reservation["attemptId"],
                "expected": json.dumps(reservation),
                "receipt": json.dumps(receipt),
            },
        )
        return bool(response.data and response.data[0].get("retained") is True)

    async def verify_erasure_owner_access_preflight(
        self, *, user_id: str, reservation: dict
    ) -> bool:
        """Before anything irreversible: can this attempt's receipt be retained at all?"""
        # Read-only schema acceptance probe, never retained as erasure evidence.
        # Old validators must refuse BEFORE the pod destroys a key, not afterwards.
        probe = {
            "agentErased": {
                "status": "erased",
                "erased": True,
                "hushhId": reservation.get("hushhId"),
                "attemptId": reservation.get("attemptId"),
                "service": "schema-probe",
                "revision": "schema-probe",
                "serviceUid": (
                    reservation.get("registrySnapshot", {}).get("backend_metadata") or {}
                ).get("serviceUid"),
                "deleted": 0,
                "alreadyAbsent": 0,
                "records": 0,
                "providerRevoked": 0,
                "providerUnconfirmed": 0,
                "providerUnavailable": 1,
                "providerCoverage": "connector_history_v1",
            },
            "resume": {"setupNonce": "0" * 16},
        }
        response = await asyncio.to_thread(
            self._db().execute_raw,
            "SELECT public.verify_erasure_owner_access_preflight(:owner, :attempt, "
            "CAST(:expected AS jsonb)) AND public.valid_erasure_owner_access_checkpoint("
            "CAST(:expected AS jsonb), CAST(:probe AS jsonb)) AS verified",
            {
                "owner": user_id,
                "attempt": reservation["attemptId"],
                "expected": json.dumps(reservation),
                "probe": json.dumps(probe),
            },
        )
        return bool(response.data and response.data[0].get("verified") is True)

    async def retain_erasure_owner_access_checkpoint(
        self, *, user_id: str, reservation: dict, checkpoint: dict
    ) -> bool:
        """Retain the pod's crypto-erase confirmation once, before any access is revoked."""
        response = await asyncio.to_thread(
            self._db().execute_raw,
            "SELECT public.retain_erasure_owner_access_checkpoint(:owner, :attempt, "
            "CAST(:expected AS jsonb), CAST(:checkpoint AS jsonb)) AS retained",
            {
                "owner": user_id,
                "attempt": reservation["attemptId"],
                "expected": json.dumps(reservation),
                "checkpoint": json.dumps(checkpoint),
            },
        )
        return bool(response.data and response.data[0].get("retained") is True)

    async def retain_erasure_owner_access(
        self, *, user_id: str, reservation: dict, receipt: dict
    ) -> bool:
        """Retain the owner-access erasure receipt once; it releases no owner authority."""
        response = await asyncio.to_thread(
            self._db().execute_raw,
            "SELECT public.retain_erasure_owner_access(:owner, :attempt, "
            "CAST(:expected AS jsonb), CAST(:receipt AS jsonb)) AS retained",
            {
                "owner": user_id,
                "attempt": reservation["attemptId"],
                "expected": json.dumps(reservation),
                "receipt": json.dumps(receipt),
            },
        )
        return bool(response.data and response.data[0].get("retained") is True)

    async def retain_erasure_compute_receipt(
        self, *, user_id: str, reservation: dict, stage: str, receipt: dict
    ) -> bool:
        """Append a compute receipt; repeated admission never grants another DELETE."""
        response = await asyncio.to_thread(
            self._db().execute_raw,
            "SELECT public.retain_erasure_compute_receipt(:owner, :attempt, "
            "CAST(:expected AS jsonb), :stage, CAST(:receipt AS jsonb)) AS retained",
            {
                "owner": user_id,
                "attempt": reservation["attemptId"],
                "expected": json.dumps(reservation),
                "stage": stage,
                "receipt": json.dumps(receipt),
            },
        )
        return bool(response.data and response.data[0].get("retained") is True)

    async def retain_erasure_substrate_inventory(self, *, user_id: str, reservation: dict) -> bool:
        """Retain the database snapshot inventory; this grants no deletion authority."""
        response = await asyncio.to_thread(
            self._db().execute_raw,
            "SELECT public.retain_erasure_substrate_inventory(:owner, :attempt, "
            "CAST(:expected AS jsonb)) AS retained",
            {
                "owner": user_id,
                "attempt": reservation["attemptId"],
                "expected": json.dumps(reservation),
            },
        )
        return bool(response.data and response.data[0].get("retained") is True)

    async def retain_erasure_writer_receipt(
        self, *, user_id: str, reservation: dict, stage: str, receipt: dict
    ) -> bool:
        """Retain writer revocation under the existing owner erasure reservation."""
        response = await asyncio.to_thread(
            self._db().execute_raw,
            "SELECT public.retain_erasure_writer_receipt(:owner, :attempt, "
            "CAST(:expected AS jsonb), :stage, CAST(:receipt AS jsonb)) AS retained",
            {
                "owner": user_id,
                "attempt": reservation["attemptId"],
                "expected": json.dumps(reservation),
                "stage": stage,
                "receipt": json.dumps(receipt),
            },
        )
        return bool(response.data and response.data[0].get("retained") is True)

    async def verify_erasure_bucket_preflight(self, *, user_id: str, reservation: dict) -> bool:
        response = await asyncio.to_thread(
            self._db().execute_raw,
            "SELECT public.verify_erasure_bucket_preflight(:owner, :attempt, "
            "CAST(:expected AS jsonb)) AS verified",
            {
                "owner": user_id,
                "attempt": reservation["attemptId"],
                "expected": json.dumps(reservation),
            },
        )
        return bool(response.data and response.data[0].get("verified") is True)

    async def retain_erasure_bucket_receipt(
        self, *, user_id: str, reservation: dict, stage: str, receipt: dict
    ) -> bool:
        """Retain bucket revocation under the existing owner erasure reservation."""
        response = await asyncio.to_thread(
            self._db().execute_raw,
            "SELECT public.retain_erasure_bucket_receipt(:owner, :attempt, "
            "CAST(:expected AS jsonb), :stage, CAST(:receipt AS jsonb)) AS retained",
            {
                "owner": user_id,
                "attempt": reservation["attemptId"],
                "expected": json.dumps(reservation),
                "stage": stage,
                "receipt": json.dumps(receipt),
            },
        )
        return bool(response.data and response.data[0].get("retained") is True)

    async def verify_erasure_mail_preflight(self, *, user_id: str, reservation: dict) -> bool:
        response = await asyncio.to_thread(
            self._db().execute_raw,
            "SELECT public.verify_erasure_mail_preflight(:owner, :attempt, "
            "CAST(:expected AS jsonb)) AS verified",
            {
                "owner": user_id,
                "attempt": reservation["attemptId"],
                "expected": json.dumps(reservation),
            },
        )
        return bool(response.data and response.data[0].get("verified") is True)

    async def retain_erasure_mail_receipt(
        self, *, user_id: str, reservation: dict, kind: str, stage: str, receipt: dict
    ) -> bool:
        """Retain mail revocation under the existing owner erasure reservation."""
        response = await asyncio.to_thread(
            self._db().execute_raw,
            "SELECT public.retain_erasure_mail_receipt(:owner, :attempt, "
            "CAST(:expected AS jsonb), :kind, :stage, CAST(:receipt AS jsonb)) AS retained",
            {
                "owner": user_id,
                "attempt": reservation["attemptId"],
                "expected": json.dumps(reservation),
                "kind": kind,
                "stage": stage,
                "receipt": json.dumps(receipt),
            },
        )
        return bool(response.data and response.data[0].get("retained") is True)

    async def verify_erasure_files_preflight(self, *, user_id: str, reservation: dict) -> bool:
        response = await asyncio.to_thread(
            self._db().execute_raw,
            "SELECT public.verify_erasure_files_preflight(:owner, :attempt, "
            "CAST(:expected AS jsonb)) AS verified",
            {
                "owner": user_id,
                "attempt": reservation["attemptId"],
                "expected": json.dumps(reservation),
            },
        )
        return bool(response.data and response.data[0].get("verified") is True)

    async def retain_erasure_files_receipt(
        self, *, user_id: str, reservation: dict, kind: str, stage: str, receipt: dict
    ) -> bool:
        """Retain Files resource removal under the existing owner erasure reservation."""
        response = await asyncio.to_thread(
            self._db().execute_raw,
            "SELECT public.retain_erasure_files_receipt(:owner, :attempt, "
            "CAST(:expected AS jsonb), :kind, :stage, CAST(:receipt AS jsonb)) AS retained",
            {
                "owner": user_id,
                "attempt": reservation["attemptId"],
                "expected": json.dumps(reservation),
                "kind": kind,
                "stage": stage,
                "receipt": json.dumps(receipt),
            },
        )
        return bool(response.data and response.data[0].get("retained") is True)

    async def verify_erasure_kms_preflight(self, *, user_id: str, reservation: dict) -> bool:
        response = await asyncio.to_thread(
            self._db().execute_raw,
            "SELECT public.verify_erasure_kms_preflight(:owner, :attempt, "
            "CAST(:expected AS jsonb)) AS verified",
            {
                "owner": user_id,
                "attempt": reservation["attemptId"],
                "expected": json.dumps(reservation),
            },
        )
        return bool(response.data and response.data[0].get("verified") is True)

    async def retain_erasure_kms_receipt(
        self, *, user_id: str, reservation: dict, stage: str, receipt: dict
    ) -> bool:
        """Retain KMS erasure under the existing owner erasure reservation."""
        response = await asyncio.to_thread(
            self._db().execute_raw,
            "SELECT public.retain_erasure_kms_receipt(:owner, :attempt, "
            "CAST(:expected AS jsonb), :stage, CAST(:receipt AS jsonb)) AS retained",
            {
                "owner": user_id,
                "attempt": reservation["attemptId"],
                "expected": json.dumps(reservation),
                "stage": stage,
                "receipt": json.dumps(receipt),
            },
        )
        return bool(response.data and response.data[0].get("retained") is True)

    async def verify_erasure_secret_preflight(self, *, user_id: str, reservation: dict) -> bool:
        response = await asyncio.to_thread(
            self._db().execute_raw,
            "SELECT public.verify_erasure_secret_preflight(:owner, :attempt, "
            "CAST(:expected AS jsonb)) AS verified",
            {
                "owner": user_id,
                "attempt": reservation["attemptId"],
                "expected": json.dumps(reservation),
            },
        )
        return bool(response.data and response.data[0].get("verified") is True)

    async def retain_erasure_secret_receipt(
        self, *, user_id: str, reservation: dict, stage: str, receipt: dict
    ) -> bool:
        """Retain secret erasure under the existing owner erasure reservation."""
        response = await asyncio.to_thread(
            self._db().execute_raw,
            "SELECT public.retain_erasure_secret_receipt(:owner, :attempt, "
            "CAST(:expected AS jsonb), :stage, CAST(:receipt AS jsonb)) AS retained",
            {
                "owner": user_id,
                "attempt": reservation["attemptId"],
                "expected": json.dumps(reservation),
                "stage": stage,
                "receipt": json.dumps(receipt),
            },
        )
        return bool(response.data and response.data[0].get("retained") is True)

    async def verify_erasure_account_preflight(self, *, user_id: str, reservation: dict) -> bool:
        response = await asyncio.to_thread(
            self._db().execute_raw,
            "SELECT public.verify_erasure_account_preflight(:owner, :attempt, "
            "CAST(:expected AS jsonb)) AS verified",
            {
                "owner": user_id,
                "attempt": reservation["attemptId"],
                "expected": json.dumps(reservation),
            },
        )
        return bool(response.data and response.data[0].get("verified") is True)

    async def retain_erasure_account_receipt(
        self, *, user_id: str, reservation: dict, stage: str, receipt: dict
    ) -> bool:
        """Retain runtime account erasure under the existing owner erasure reservation."""
        response = await asyncio.to_thread(
            self._db().execute_raw,
            "SELECT public.retain_erasure_account_receipt(:owner, :attempt, "
            "CAST(:expected AS jsonb), :stage, CAST(:receipt AS jsonb)) AS retained",
            {
                "owner": user_id,
                "attempt": reservation["attemptId"],
                "expected": json.dumps(reservation),
                "stage": stage,
                "receipt": json.dumps(receipt),
            },
        )
        return bool(response.data and response.data[0].get("retained") is True)

    async def reserve_erasure_grant_release(self, *, user_id: str, reservation: dict) -> bool:
        """Fence shared project admission; this alone never authorizes a policy write."""
        response = await asyncio.to_thread(
            self._db().execute_raw,
            "SELECT public.reserve_erasure_grant_release(:owner, :attempt, CAST(:expected AS jsonb)) AS retained",
            {
                "owner": user_id,
                "attempt": reservation["attemptId"],
                "expected": json.dumps(reservation),
            },
        )
        return bool(response.data and response.data[0].get("retained") is True)

    async def retain_erasure_runtime_grant_receipt(
        self, *, user_id: str, reservation: dict, stage: str, receipt: dict
    ) -> bool:
        response = await asyncio.to_thread(
            self._db().execute_raw,
            "SELECT public.retain_erasure_runtime_grant_receipt(:owner,:attempt,CAST(:expected AS jsonb),:stage,CAST(:receipt AS jsonb)) AS retained",
            {
                "owner": user_id,
                "attempt": reservation["attemptId"],
                "expected": json.dumps(reservation),
                "stage": stage,
                "receipt": json.dumps(receipt),
            },
        )
        return bool(response.data and response.data[0].get("retained") is True)

    async def retain_erasure_repository_grant_receipt(
        self, *, user_id: str, reservation: dict, stage: str, receipt: dict
    ) -> bool:
        response = await asyncio.to_thread(
            self._db().execute_raw,
            "SELECT public.retain_erasure_repository_grant_receipt(:owner,:attempt,CAST(:expected AS jsonb),:stage,CAST(:receipt AS jsonb)) AS retained",
            {
                "owner": user_id,
                "attempt": reservation["attemptId"],
                "expected": json.dumps(reservation),
                "stage": stage,
                "receipt": json.dumps(receipt),
            },
        )
        return bool(response.data and response.data[0].get("retained") is True)

    async def reserve_erasure_bootstrap_grants(
        self, *, user_id: str, reservation: dict, recovery_member: str
    ) -> bool:
        response = await asyncio.to_thread(
            self._db().execute_raw,
            "SELECT public.reserve_erasure_bootstrap_grants(:owner,:attempt,CAST(:expected AS jsonb),:member) AS retained",
            {
                "owner": user_id,
                "attempt": reservation["attemptId"],
                "expected": json.dumps(reservation),
                "member": recovery_member,
            },
        )
        return bool(response.data and response.data[0].get("retained") is True)

    async def retain_erasure_bootstrap_grant_receipt(
        self, *, user_id: str, reservation: dict, grant_key: str, stage: str, receipt: dict
    ) -> bool:
        response = await asyncio.to_thread(
            self._db().execute_raw,
            "SELECT public.retain_erasure_bootstrap_grant_receipt(:owner,:attempt,CAST(:expected AS jsonb),:grant_key,:stage,CAST(:receipt AS jsonb)) AS retained",
            {
                "owner": user_id,
                "attempt": reservation["attemptId"],
                "expected": json.dumps(reservation),
                "grant_key": grant_key,
                "stage": stage,
                "receipt": json.dumps(receipt),
            },
        )
        return bool(response.data and response.data[0].get("retained") is True)

    async def retain_erasure_repository_inventory(
        self, *, user_id: str, reservation: dict, receipt: dict
    ) -> bool:
        response = await asyncio.to_thread(
            self._db().execute_raw,
            "SELECT public.retain_erasure_repository_inventory(:owner,:attempt,CAST(:expected AS jsonb),CAST(:receipt AS jsonb)) AS retained",
            {
                "owner": user_id,
                "attempt": reservation["attemptId"],
                "expected": json.dumps(reservation),
                "receipt": json.dumps(receipt),
            },
        )
        return bool(response.data and response.data[0].get("retained") is True)

    async def retain_erasure_repository_retention(
        self, *, user_id: str, reservation: dict, receipt: dict
    ) -> bool:
        response = await asyncio.to_thread(
            self._db().execute_raw,
            "SELECT public.retain_erasure_repository_retention(:owner,:attempt,CAST(:expected AS jsonb),CAST(:receipt AS jsonb)) AS retained",
            {
                "owner": user_id,
                "attempt": reservation["attemptId"],
                "expected": json.dumps(reservation),
                "receipt": json.dumps(receipt),
            },
        )
        return bool(response.data and response.data[0].get("retained") is True)

    async def reserve_erasure(self, *, user_id: str) -> dict:
        """Retain the current resource snapshot and close ordinary pod admission."""
        try:
            response = await asyncio.to_thread(
                self._db().execute_raw,
                "SELECT public.reserve_personal_agent_erasure(:owner, :attempt) AS reservation",
                {"owner": user_id, "attempt": uuid.uuid4().hex},
            )
            if not response.data or not isinstance(response.data[0].get("reservation"), dict):
                raise RuntimeError("erasure reservation not acknowledged")
            reservation = dict(response.data[0]["reservation"])
            from hushh_mcp.services.personal_agent_cloud_removal import CloudRemovalStore

            # Dispatch proof belongs to the common cloud-removal ledger.
            await CloudRemovalStore(self).require_cloud_execution(user_id, reservation["attemptId"])
            return reservation
        except Exception:
            raise RuntimeError("personal agent erasure admission unavailable") from None

    async def restore_stale_erasure_reservation(
        self, *, user_id: str, attempt_id: str, evidence: dict[str, Any]
    ) -> bool:
        """Restore one unstarted reservation after the live pod was rediscovered.

        The database function rechecks the immutable reservation, tombstones and
        account-deletion barrier under the owner locks. The hash is read inside the
        database rather than reconstructed in Python because PostgreSQL's canonical
        JSONB text representation is the authority for the snapshot digest.
        """
        digest = await asyncio.to_thread(
            self._db().execute_raw,
            "SELECT encode(sha256(convert_to((backend_metadata->'erasure'->'registrySnapshot')::text, 'UTF8')), 'hex') AS digest "
            "FROM personal_agent_registry WHERE user_id = :owner",
            {"owner": user_id},
        )
        rows = list(digest.data or [])
        snapshot_sha256 = str(rows[0].get("digest") or "") if rows else ""
        if not snapshot_sha256:
            return False
        response = await asyncio.to_thread(
            self._db().execute_raw,
            "SELECT public.restore_personal_agent_erasure_reservation(:owner,:attempt,:snapshot,CAST(:evidence AS jsonb)) AS restored",
            {
                "owner": user_id,
                "attempt": attempt_id,
                "snapshot": snapshot_sha256,
                "evidence": json.dumps(evidence),
            },
        )
        return bool(response.data and response.data[0].get("restored") is True)

    async def upsert(
        self,
        *,
        user_id: str,
        hushh_id: str,
        phone_e164_hash: str,
        status: str,
        pod_pubkey: Optional[str] = None,
        pod_key_id: Optional[str] = None,
        pod_key_wrapping_alg: Optional[str] = None,
        external_agent_id: Optional[str] = None,
        a2a_route: Optional[str] = None,
        backend: Optional[str] = None,
        # The owner's chosen handle for their space (product-facing, user-set).
        # Written by the space-name settings path, never at provision. None here
        # is dropped, so provisioning does not clobber a name the owner set.
        space_id: Optional[str] = None,
        # The opaque cost-attribution id (engineering, minted at provision). A
        # different value from space_id on purpose: this one becomes a cloud label.
        billing_space_id: Optional[str] = None,
        backend_metadata: Optional[dict] = None,
        attestation_ref: Optional[str] = None,
        liveness_mode: Optional[str] = None,
        deployment_target: Optional[str] = None,
        model_credential_mode: Optional[str] = None,
        user_cloud_project: Optional[str] = None,
        user_cloud_region: Optional[str] = None,
        user_cloud_bootstrap_sa: Optional[str] = None,
        # Dev-only migration 947; only the hub's own key pull supplies these.
        pod_signing_pubkey: Optional[str] = None,
        pod_signing_key_id: Optional[str] = None,
    ) -> None:
        # None fields are dropped so a PENDING/logical row (phone-verify seam, or the
        # NullBackend) leaves them at the schema NULL default; a full provision with a
        # real backend handle fills in the host fields.
        data = {
            "user_id": user_id,
            "hushh_id": hushh_id,
            "phone_e164_hash": phone_e164_hash,
            "pod_pubkey": pod_pubkey,
            "pod_key_id": pod_key_id,
            "pod_key_wrapping_alg": pod_key_wrapping_alg,
            "external_agent_id": external_agent_id,
            "a2a_route": a2a_route,
            "backend": backend,
            "space_id": space_id,
            "billing_space_id": billing_space_id,
            "backend_metadata": backend_metadata,
            "attestation_ref": attestation_ref,
            # Pinned from the handle at creation. None (any backend that does not
            # report one) leaves the schema default rather than guessing a tier.
            "liveness_mode": liveness_mode,
            # The per-person deployment axes (migration 906). Recorded on the row that
            # the provision actually used, so what happened and what was asked for can
            # be compared later. None leaves the column NULL, which honestly means "the
            # deployment default" -- which is what every pre-906 row is.
            "deployment_target": deployment_target,
            "model_credential_mode": model_credential_mode,
            # Carried on every write for a user-cloud row: the INSERT half of an upsert
            # is checked before the conflict resolves, so a status write that names
            # deployment_target without the project trips
            # personal_agent_registry_user_gcp_needs_project_check (seen live
            # 2026-09-02 while recording provisioning_failed).
            "user_cloud_project": user_cloud_project,
            "user_cloud_region": user_cloud_region,
            "user_cloud_bootstrap_sa": user_cloud_bootstrap_sa,
            "pod_signing_pubkey": pod_signing_pubkey,
            "pod_signing_key_id": pod_signing_key_id,
            "status": status,
        }
        data = {k: v for k, v in data.items() if v is not None}

        # Stamp the transition time ourselves. The column defaults to now() but a
        # DEFAULT only fires on INSERT and there is no ON UPDATE trigger (migration
        # 900), so on every subsequent upsert `updated_at` would keep reporting the
        # moment the row was first created. Nothing could then say how long a pod
        # has been booting -- and "how long has this been going" is precisely what
        # the onboarding progress surface has to answer honestly. `health.py`
        # currently works around the gap with an age heuristic.
        now = datetime.now(timezone.utc).isoformat()
        data["updated_at"] = now
        # Set once, when the agent actually becomes usable. Left alone on every
        # other transition so a re-provision cannot rewrite the original activation
        # time, and never cleared, so it stays a durable record of first activation.
        if status == "provisioned":
            data["provisioned_at"] = now

        await asyncio.to_thread(
            lambda: self._db().table(_REGISTRY).upsert(data, on_conflict="user_id").execute()
        )

        # Narrative, AFTER authority. This is the one funnel every status writer
        # already passes through (the two _record closures and both direct upserts),
        # which is why the appender lives here and not at any call site -- a call
        # site emitter misses the row-creating INSERT and the key-rotation write.
        #
        # After, not atomically-with: db_client exposes no caller-facing transaction,
        # and the ordering is the safety property anyway. A lost narrative row costs
        # a missing frame that the stream's snapshot repairs from this row within one
        # segment; a narrative row describing a write that failed would be a story
        # about something that never happened. Fail-safe by contract: `append` cannot
        # raise into a provisioning path.
        from hushh_mcp.services.pod_lifecycle_log import (  # noqa: PLC0415
            STAGE_BY_REGISTRY_STATUS,
            append,
        )

        stage = STAGE_BY_REGISTRY_STATUS.get(status)
        if stage:
            await append(
                user_id,
                stage=stage,
                registry_status=status,
                hushh_id=hushh_id,
            )

    async def get(self, user_id: str, *, join_on_cancel: bool = False) -> Optional[dict]:
        return await read_placement_row(
            self._db(), _REGISTRY, user_id, join_on_cancel=join_on_cancel
        )

    async def set_space_name(self, *, user_id: str, space_name: str) -> bool:
        """Update only an existing owner's handle, preserving lifecycle authority.

        A name edit must not replay an earlier status, reset transition timestamps,
        or recreate a row removed by account deletion. UPDATE's returned rows are
        the acknowledgement; a separate existence check would race with deletion.
        """

        def write() -> bool:
            response = (
                self._db()
                .table(_REGISTRY)
                .update({"space_id": space_name})
                .eq("user_id", user_id)
                .execute()
            )
            if not isinstance(response.data, list):
                raise RuntimeError("Space name update acknowledgement unavailable")
            return bool(response.data)

        return await asyncio.to_thread(write)

    async def get_by_hushh_id(self, hushh_id: str) -> Optional[dict]:
        """Reverse lookup for callers that know the HusshID but not the user.

        Used by the pod key-registration route: a pod knows its own HusshID (it is
        the agent's identity) and nothing else about its owner. ``hushh_id`` is
        UNIQUE in migration 900, so this is a single row by construction.
        """
        normalized = str(hushh_id or "").strip()
        if not normalized:
            return None
        response = await asyncio.to_thread(
            lambda: (
                self._db()
                .table(_REGISTRY)
                .select("*")
                .eq("hushh_id", normalized)
                .limit(1)
                .execute()
            )
        )
        rows = response.data or []
        return rows[0] if rows else None

    # -- liveness (migration 905) ---------------------------------------------

    async def record_heartbeat(
        self, *, hushh_id: str, observed: Optional[dict] = None
    ) -> Optional[dict]:
        """A pod said it is alive. Returns the matched row, or None.

        ``observed`` is the pod's self-report of WHICH build it runs (``imageTag``,
        ``revision``), written under ``backend_metadata.observed`` -- a key of its
        own, separate from ``source_image`` / ``image_digest`` which record what the
        hub DEPLOYED. The two are kept apart on purpose so they can disagree, and
        the disagreement (a pod running older code than its row claims) is visible
        instead of overwritten. Written only when it changed, so a steady pod's
        every-60s beat stays one UPDATE.

        Keyed by ``hushh_id`` because that is the only identity a pod knows about
        itself -- it holds no user id, by design, so the heartbeat cannot be written
        by user. ``hushh_id`` is UNIQUE (migration 900), so this touches one row.

        The empty return is load-bearing rather than decorative: a heartbeat for a
        HusshID with no row means a pod is running that the registry does not know
        about -- an orphan, which is a real and billable condition. Swallowing that
        as success would hide it, so the caller gets the fact and logs it.

        The ROW rather than a bool because the update already returns it. A pod's
        first beat is what tells the hub the pod is up and warm, which is the moment
        to finish provisioning -- and deciding that needs the row's status. Fetching
        it separately would be a second query on every beat of every pod in the
        fleet, forever, to serve a case that arises once per pod's lifetime.

        Writes ``health_state='healthy'`` alongside the timestamp. A pod that
        successfully authenticated to the hub and reported in IS healthy by the only
        definition available here, and leaving the verdict stale while the
        observation advances is how the two columns would drift apart.

        Deliberately does NOT touch ``updated_at``. That column tracks lifecycle
        transitions and is what the onboarding surface reads to answer "how long has
        this been provisioning"; a heartbeat every 60s would reset it continuously
        and destroy that meaning.
        """
        normalized = str(hushh_id or "").strip()
        if not normalized:
            return None
        now = datetime.now(timezone.utc).isoformat()
        response = await asyncio.to_thread(
            lambda: (
                self._db()
                .table(_REGISTRY)
                .update(
                    {
                        "last_heartbeat_at": now,
                        "health_state": "healthy",
                        # Any successful heartbeat clears the failure streak. A pod that
                        # is answering again is not "still failing, but less" -- the
                        # streak counts CONSECUTIVE failures and must restart at zero, or
                        # a pod that flaps would eventually cross the heal threshold on
                        # accumulated non-consecutive blips.
                        "liveness_failures": 0,
                    }
                )
                .eq("hushh_id", normalized)
                .execute()
            )
        )
        rows = list(response.data or [])
        row = rows[0] if rows else None
        if row is not None:
            from hushh_mcp.services.pod_binding_contract import sanitize_pod_capabilities

            meta = dict(row.get("backend_metadata") or {})
            current = meta.get("observed")
            current_caps = meta.get("podCapabilities")
            observed_fields: Optional[dict[str, Any]] = None
            reported_caps: Optional[dict[str, bool]] = None
            if isinstance(observed, dict):
                observed_fields = {
                    key: value for key, value in observed.items() if key != "podCapabilities"
                } or None
                reported_caps = sanitize_pod_capabilities(observed.get("podCapabilities"))
            if not observed_fields and current:
                # A bodyless beat from a row that carries a self-report: the process
                # beating now is one that does not report (an older image), so the
                # old report is no longer what the pod says it is. Seen live
                # 2026-09-03: a draining hub revision moved a pod BACK to an older
                # image, the older pod beat without a body, and the stale report
                # kept the status claiming the newer build was running.
                await asyncio.to_thread(
                    self._db().execute_raw,
                    """
                    UPDATE personal_agent_registry
                    SET backend_metadata = coalesce(backend_metadata, '{}'::jsonb) - 'observed'
                    WHERE hushh_id = :hushh_id
                    """,
                    {"hushh_id": normalized},
                )
                meta.pop("observed", None)
                row = {**row, "backend_metadata": meta}
            elif observed_fields and current != observed_fields:
                await asyncio.to_thread(
                    self._db().execute_raw,
                    """
                    UPDATE personal_agent_registry
                    SET backend_metadata = jsonb_set(
                            coalesce(backend_metadata, '{}'::jsonb),
                            '{observed}',
                            CAST(:observed AS jsonb),
                            true
                        )
                    WHERE hushh_id = :hushh_id
                    """,
                    {"hushh_id": normalized, "observed": json.dumps(observed_fields)},
                )
                meta["observed"] = observed_fields
                row = {**row, "backend_metadata": meta}
            if not reported_caps and current_caps:
                await asyncio.to_thread(
                    self._db().execute_raw,
                    """
                    UPDATE personal_agent_registry
                    SET backend_metadata = coalesce(backend_metadata, '{}'::jsonb) - 'podCapabilities'
                    WHERE hushh_id = :hushh_id
                    """,
                    {"hushh_id": normalized},
                )
                meta.pop("podCapabilities", None)
                row = {**row, "backend_metadata": meta}
            elif reported_caps and current_caps != reported_caps:
                await asyncio.to_thread(
                    self._db().execute_raw,
                    """
                    UPDATE personal_agent_registry
                    SET backend_metadata = jsonb_set(
                            coalesce(backend_metadata, '{}'::jsonb),
                            '{podCapabilities}',
                            CAST(:pod_capabilities AS jsonb),
                            true
                        )
                    WHERE hushh_id = :hushh_id
                    """,
                    {
                        "hushh_id": normalized,
                        "pod_capabilities": json.dumps(reported_caps),
                    },
                )
                meta["podCapabilities"] = reported_caps
                row = {**row, "backend_metadata": meta}
        return row

    # -- owner-direct admission records (Lane A) --------------------------------------
    #
    # Three small JSONB merges under `backend_metadata`, the same shape
    # `record_image_upgrade` and the heartbeat's `observed` use: touch one key, keep
    # everything else, never rewrite the column wholesale.

    async def record_binding(
        self,
        *,
        user_id: str,
        device_id: str,
        record: dict,
        puppy_approval: Optional[dict] = None,
    ) -> bool:
        return await direct_admission.record_binding(
            self._db(),
            user_id=user_id,
            device_id=device_id,
            record=record,
            puppy_approval=puppy_approval,
        )

    async def record_endpoint(
        self,
        *,
        user_id: str,
        hushh_id: str,
        pod_key_id: str,
        pod_public_key: str,
        service_uid: str,
        url: str,
    ) -> dict | None:
        return await direct_admission.record_endpoint(
            self._db(),
            user_id=user_id,
            hushh_id=hushh_id,
            pod_key_id=pod_key_id,
            pod_public_key=pod_public_key,
            service_uid=service_uid,
            url=url,
        )

    async def record_puppy_access(
        self,
        *,
        user_id: str,
        device_id: str,
        access: dict,
        readiness: dict | None,
        previous: dict | None,
    ) -> int | None:
        """Persist one owner's Puppy choice without replacing other pod metadata."""
        from hushh_mcp.services.pod_binding_contract import (
            POD_CAPABILITY_DESKTOP_DEVICE_PLATFORMS,
        )

        response = await asyncio.to_thread(
            self._db().execute_raw,
            """
            UPDATE personal_agent_registry
            SET backend_metadata = jsonb_set(
                    coalesce(backend_metadata, '{}'::jsonb),
                    '{puppyAccess}',
                    coalesce(backend_metadata->'puppyAccess', '{}'::jsonb)
                        || CAST(:record AS jsonb),
                    true
                )
            WHERE user_id = :user_id
              AND status = 'provisioned' AND pod_key_id = :pod_key_id
              AND backend_metadata->>'serviceUid' = :service_uid
              AND (NOT :enabled OR (
                  backend_metadata->>'ingress' = 'direct'
                  AND backend_metadata->'directReadiness' = CAST(:readiness AS jsonb)
                  AND backend_metadata->'puppyAccess'->:device_id IS NOT DISTINCT FROM CAST(:previous AS jsonb)
              ))
              AND NOT (backend_metadata ? 'erasure')
              AND EXISTS (SELECT 1 FROM trusted_devices d
                  WHERE d.user_id = personal_agent_registry.user_id AND d.device_id = :device_id
                  AND d.status = 'active'
                  AND d.platform IN ('macos', 'windows', 'linux')
                  AND (
                      NOT :enabled
                      OR d.platform = 'macos'
                      OR (
                          jsonb_typeof(personal_agent_registry.backend_metadata->'podCapabilities') = 'array'
                          AND personal_agent_registry.backend_metadata->'podCapabilities'
                              @> jsonb_build_array(CAST(:desktop_platforms_cap AS text))
                      )
                      OR (
                          jsonb_typeof(personal_agent_registry.backend_metadata->'podCapabilities') = 'object'
                          AND personal_agent_registry.backend_metadata->'podCapabilities'->:desktop_platforms_cap
                              = 'true'::jsonb
                      )
                  ))
              AND ((deployment_target = ANY(:owner_cloud_targets) AND CAST(:sandbox AS jsonb) IS NULL)
                OR (deployment_target = 'ace' AND backend = 'ace'
                    AND backend_metadata->>'tenancy' = 'hussh-hosted'
                    AND backend_metadata->'hostedAceAdmission' = CAST(:sandbox AS jsonb)
                    AND backend_metadata->>'url' = (CAST(:sandbox AS jsonb)->>'url')))
            RETURNING coalesce((backend_metadata->'bindings'->:device_id->>'version')::int, 0)
                AS binding_version
            """,
            {
                **puppy_placement_bind(access),
                "user_id": user_id,
                "device_id": device_id,
                "record": json.dumps({device_id: access}),
                "enabled": access["enabled"],
                "pod_key_id": access["podKeyId"],
                "service_uid": access["serviceUid"],
                "readiness": json.dumps(readiness),
                "previous": json.dumps(previous) if previous is not None else None,
                "desktop_platforms_cap": POD_CAPABILITY_DESKTOP_DEVICE_PLATFORMS,
            },
        )
        rows = list(getattr(response, "data", None) or [])
        if not rows:
            return None
        return int(rows[0]["binding_version"])

    async def record_puppy_model_selection(
        self,
        *,
        user_id: str,
        device_id: str,
        command: dict,
        expected_version: int,
        approval: dict,
        readiness: dict,
    ) -> Optional[dict]:
        """CAS one owner command to the current private pod and Puppy grant.

        A retry with the same request ID and payload reads back the first
        command. An unrelated write must present the current version. All
        authority predicates are checked again at the SQL write boundary.
        """
        response = await asyncio.to_thread(
            self._db().execute_raw,
            """
            UPDATE personal_agent_registry
            SET backend_metadata = CASE
                WHEN backend_metadata->'puppyModelSelection'->:device_id->>'id' = :request_id
                THEN backend_metadata
                ELSE jsonb_set(
                    coalesce(backend_metadata, '{}'::jsonb),
                    '{puppyModelSelection}',
                    coalesce(backend_metadata->'puppyModelSelection', '{}'::jsonb)
                        || jsonb_build_object(:device_id, CAST(:command AS jsonb)),
                    true
                )
              END
            WHERE user_id = :user_id AND hushh_id = :hushh_id
              AND status = 'provisioned' AND NOT (backend_metadata ? 'erasure')
              AND EXISTS (SELECT 1 FROM trusted_devices d
                  WHERE d.user_id = personal_agent_registry.user_id AND d.device_id = :device_id
                  AND d.status = 'active' AND d.platform IN ('macos', 'windows', 'linux'))
              AND ((deployment_target = ANY(:owner_cloud_targets) AND CAST(:sandbox AS jsonb) IS NULL)
                OR (deployment_target = 'ace' AND backend = 'ace'
                    AND backend_metadata->>'tenancy' = 'hussh-hosted'
                    AND backend_metadata->'hostedAceAdmission' = CAST(:sandbox AS jsonb)
                    AND backend_metadata->>'url' = (CAST(:sandbox AS jsonb)->>'url')))
              AND pod_key_id = :pod_key_id
              AND backend_metadata->>'serviceUid' = :service_uid
              AND backend_metadata->>'ingress' = 'direct'
              AND backend_metadata->'puppyAccess'->:device_id = CAST(:approval AS jsonb)
              AND backend_metadata->'directReadiness' = CAST(:readiness AS jsonb)
              AND (
                (backend_metadata->'puppyModelSelection'->:device_id->>'id' = :request_id
                 AND backend_metadata->'puppyModelSelection'->:device_id->>'model' = :model
                 AND backend_metadata->'puppyModelSelection'->:device_id->>'catalogVersion' = :catalog_version)
                OR (
                  backend_metadata->'puppyModelSelection'->:device_id->>'id' IS DISTINCT FROM :request_id
                  AND coalesce((backend_metadata->'puppyModelSelection'->:device_id->>'version')::int, 0)
                      = :expected_version
                )
              )
            RETURNING backend_metadata->'puppyModelSelection'->:device_id AS selection
            """,
            {
                **puppy_placement_bind(approval),
                "user_id": user_id,
                "device_id": device_id,
                "hushh_id": command["hushhId"],
                "pod_key_id": command["podKeyId"],
                "service_uid": command["serviceUid"],
                "request_id": command["id"],
                "model": command["model"],
                "catalog_version": command["catalogVersion"],
                "expected_version": expected_version,
                "command": json.dumps(command),
                "approval": json.dumps(approval),
                "readiness": json.dumps(readiness),
            },
        )
        rows = list(getattr(response, "data", None) or [])
        return rows[0]["selection"] if rows else None

    async def ack_puppy_model_selection(
        self,
        *,
        user_id: str,
        device_id: str,
        previous: dict,
        settled: dict,
        approval: dict,
        readiness: dict,
    ) -> Optional[dict]:
        """Settle only the exact unexpired command for the same service."""
        response = await asyncio.to_thread(
            self._db().execute_raw,
            """
            UPDATE personal_agent_registry
            SET backend_metadata = jsonb_set(
                coalesce(backend_metadata, '{}'::jsonb),
                '{puppyModelSelection}',
                coalesce(backend_metadata->'puppyModelSelection', '{}'::jsonb)
                    || jsonb_build_object(:device_id, CAST(:settled AS jsonb)),
                true
            )
            WHERE user_id = :user_id AND hushh_id = :hushh_id
              AND status = 'provisioned' AND NOT (backend_metadata ? 'erasure')
              AND EXISTS (SELECT 1 FROM trusted_devices d
                  WHERE d.user_id = personal_agent_registry.user_id AND d.device_id = :device_id
                  AND d.status = 'active' AND d.platform IN ('macos', 'windows', 'linux'))
              AND ((deployment_target = ANY(:owner_cloud_targets) AND CAST(:sandbox AS jsonb) IS NULL)
                OR (deployment_target = 'ace' AND backend = 'ace'
                    AND backend_metadata->>'tenancy' = 'hussh-hosted'
                    AND backend_metadata->'hostedAceAdmission' = CAST(:sandbox AS jsonb)
                    AND backend_metadata->>'url' = (CAST(:sandbox AS jsonb)->>'url')))
              AND pod_key_id = :pod_key_id
              AND backend_metadata->>'serviceUid' = :service_uid
              AND backend_metadata->>'ingress' = 'direct'
              AND backend_metadata->'puppyAccess'->:device_id = CAST(:approval AS jsonb)
              AND backend_metadata->'directReadiness' = CAST(:readiness AS jsonb)
              AND backend_metadata->'puppyModelSelection'->:device_id = CAST(:previous AS jsonb)
              AND (backend_metadata->'puppyModelSelection'->:device_id->>'expiresAt')::bigint
                    > :now_ms
            RETURNING backend_metadata->'puppyModelSelection'->:device_id AS selection
            """,
            {
                **puppy_placement_bind(approval),
                "user_id": user_id,
                "device_id": device_id,
                "hushh_id": previous["hushhId"],
                "pod_key_id": previous["podKeyId"],
                "service_uid": previous["serviceUid"],
                "approval": json.dumps(approval),
                "readiness": json.dumps(readiness),
                "previous": json.dumps(previous),
                "settled": json.dumps(settled),
                "now_ms": settled["acknowledgedAt"],
            },
        )
        rows = list(getattr(response, "data", None) or [])
        return rows[0]["selection"] if rows else None

    async def move_hosted_address(
        self, *, user_id: str, hushh_id: str, pod_pubkey: str, old_url: str, new_url: str
    ) -> bool:
        """Replace only the address of an active hosted agent, while it still has the old one.

        One statement on the live row, so whatever another request saved since the
        caller's read stays, and a deletion that has started is never undone.
        """
        response = await asyncio.to_thread(
            self._db().execute_raw,
            """
            UPDATE personal_agent_registry
            SET a2a_route = :new_url,
                updated_at = now(),
                backend_metadata = backend_metadata
                    || jsonb_build_object('url', CAST(:new_url AS text))
                    || CASE WHEN jsonb_typeof(backend_metadata->'directReadiness') = 'object'
                        THEN jsonb_build_object('directReadiness', backend_metadata->'directReadiness'
                            || jsonb_build_object('url', CAST(:new_url AS text)))
                        ELSE '{}'::jsonb END
                    || CASE WHEN jsonb_typeof(backend_metadata->'hostedAceAdmission') = 'object'
                        THEN jsonb_build_object('hostedAceAdmission', backend_metadata->'hostedAceAdmission'
                            || jsonb_build_object('url', CAST(:new_url AS text)))
                        ELSE '{}'::jsonb END
            WHERE user_id = :user_id AND hushh_id = :hushh_id
              AND status = 'provisioned' AND backend = 'ace' AND deployment_target = 'ace'
              AND pod_pubkey = :pod_pubkey
              AND rtrim(backend_metadata->>'url', '/') = :old_url
              AND NOT (backend_metadata ? 'erasure')
            RETURNING user_id
            """,
            {
                "user_id": user_id,
                "hushh_id": hushh_id,
                "pod_pubkey": pod_pubkey,
                "old_url": old_url,
                "new_url": new_url,
            },
        )
        return bool(getattr(response, "data", None))

    async def record_direct_readiness(
        self,
        *,
        user_id: str,
        hushh_id: str,
        service_uid: str,
        pod_key_id: str,
        url: str,
        verified_at: str,
    ) -> bool:
        return await direct_admission.record_direct_readiness(
            self._db(),
            user_id=user_id,
            hushh_id=hushh_id,
            service_uid=service_uid,
            pod_key_id=pod_key_id,
            url=url,
            verified_at=verified_at,
        )

    async def record_direct_ingress_observed(
        self,
        *,
        user_id: str,
        hushh_id: str,
        service_uid: str,
        pod_key_id: str,
        url: str,
    ) -> bool:
        return await direct_admission.record_direct_ingress_observed(
            self._db(),
            user_id=user_id,
            hushh_id=hushh_id,
            service_uid=service_uid,
            pod_key_id=pod_key_id,
            url=url,
        )

    async def record_upgrade_approval(self, *, user_id: str, approval: dict) -> Optional[dict]:
        from hushh_mcp.services.pod_update_approval_store import record_upgrade_approval

        return await record_upgrade_approval(self, user_id=user_id, approval=approval)

    async def record_upgrade_deferral(self, *, user_id: str, deferral: dict) -> Optional[dict]:
        """Persist a server-side reminder without creating an upgrade operation."""
        release_id = str(deferral.get("releaseId") or "").strip()
        if not release_id:
            raise ValueError("upgrade deferral release is required")
        response = await asyncio.to_thread(
            self._db().execute_raw,
            """
            UPDATE personal_agent_registry
            SET backend_metadata = jsonb_set(
                    coalesce(backend_metadata, '{}'::jsonb),
                    '{upgradeDeferral}', CAST(:deferral AS jsonb), true
                )
            WHERE user_id = :user_id
              AND status = 'provisioned'
              AND (
                    backend_metadata->'upgradeApproval' IS NULL
                    OR backend_metadata->'upgradeApproval'->>'releaseId' <> :release_id
                  )
            RETURNING backend_metadata
            """,
            {
                "user_id": user_id,
                "release_id": release_id,
                "deferral": json.dumps(deferral),
            },
        )
        rows = list(getattr(response, "data", None) or [])
        if not rows:
            return None
        metadata = rows[0].get("backend_metadata") or {}
        return metadata.get("upgradeDeferral") if isinstance(metadata, dict) else None

    async def append_pending_tombstone(self, *, user_id: str, entry: dict) -> None:
        """Queue one owner-signed revocation for the pod's next heartbeat to collect."""
        await asyncio.to_thread(
            self._db().execute_raw,
            """
            UPDATE personal_agent_registry
            SET backend_metadata = jsonb_set(
                    coalesce(backend_metadata, '{}'::jsonb),
                    '{pendingTombstones}',
                    coalesce(backend_metadata->'pendingTombstones', '[]'::jsonb)
                        || CAST(:entry AS jsonb),
                    true
                )
            WHERE user_id = :user_id
            """,
            {"user_id": user_id, "entry": json.dumps([entry])},
        )

    async def clear_pending_tombstones(self, *, hushh_id: str, intent_ids: list[str]) -> None:
        """Drop the intents a pod reported applied. Keyed by HusshID: the beat knows no user."""
        if not intent_ids:
            return
        # Filter the row version held by this UPDATE. A prior read followed by
        # replacement could erase a concurrently appended, unacknowledged intent.
        await asyncio.to_thread(
            self._db().execute_raw,
            """
            UPDATE personal_agent_registry
            SET backend_metadata = jsonb_set(
                backend_metadata,
                '{pendingTombstones}',
                coalesce((
                    SELECT jsonb_agg(item ORDER BY ordinal)
                    FROM jsonb_array_elements(backend_metadata->'pendingTombstones')
                         WITH ORDINALITY AS queue(item, ordinal)
                    WHERE NOT coalesce(
                        CAST(:applied AS jsonb) ? (item->'intent'->>'intentId'), false
                    )
                ), '[]'::jsonb),
                true
            )
            WHERE hushh_id = :hushh_id
              AND jsonb_typeof(backend_metadata->'pendingTombstones') = 'array'
            """,
            {"hushh_id": hushh_id, "applied": json.dumps(intent_ids)},
        )

    async def set_health_state(
        self,
        *,
        user_id: str,
        health_state: str,
        liveness_failures: Optional[int] = None,
        probed: bool = False,
        healed: bool = False,
    ) -> None:
        """Record the hub's VERDICT about a pod (and, optionally, that it probed/healed).

        Separate from :meth:`record_heartbeat` because the two have different
        authors: a heartbeat is the pod's own claim, this is the hub's judgment about
        it. Keeping the writers separate is what stops a judgment from ever
        masquerading as an observation -- ``last_heartbeat_at`` is never written
        here, so no amount of hub-side reasoning can fabricate evidence that a pod
        spoke.
        """
        data: dict[str, Any] = {"health_state": health_state}
        if liveness_failures is not None:
            data["liveness_failures"] = int(liveness_failures)
        now = datetime.now(timezone.utc).isoformat()
        if probed:
            data["last_probe_at"] = now
        if healed:
            data["last_healed_at"] = now
        await asyncio.to_thread(
            lambda: self._db().table(_REGISTRY).update(data).eq("user_id", user_id).execute()
        )

    async def set_liveness_mode(self, *, user_id: str, liveness_mode: str) -> None:
        """Pin the rule by which this pod's silence is to be read.

        Called at provision time with the mode the pod was ACTUALLY created with, so
        a later change to ``HUSSH_POD_MIN_INSTANCES`` cannot retroactively re-judge a
        fleet that was built under the old setting. See migration 905 for why this
        is per-row rather than read from the environment.
        """
        normalized = str(liveness_mode or "").strip()
        if normalized not in ("warm", "economy"):
            return
        await asyncio.to_thread(
            lambda: (
                self._db()
                .table(_REGISTRY)
                .update({"liveness_mode": normalized})
                .eq("user_id", user_id)
                .execute()
            )
        )

    # -- the person's own cloud (migration 906) --------------------------------

    async def set_user_cloud(
        self,
        *,
        user_id: str,
        project: str,
        deployment_target: str,
        model_credential_mode: str,
        region: Optional[str] = None,
        bootstrap_sa: Optional[str] = None,
        authorized: bool = False,
    ) -> bool:
        """Record proven cloud coordinates without replacing an existing pod."""
        from hushh_mcp.services.personal_agent_cloud_assignment import record_cloud

        return await asyncio.to_thread(
            record_cloud,
            self._db(),
            user_id=user_id,
            project=project,
            deployment_target=deployment_target,
            model_credential_mode=model_credential_mode,
            region=region,
            bootstrap_sa=bootstrap_sa,
            authorized=authorized,
        )

    async def set_hosted_cloud(
        self,
        *,
        user_id: str,
        deployment_target: str,
        expected_row: dict[str, Any] | None,
        model_credential_mode: Optional[str] = None,
    ) -> bool:
        """Publish hosting intent only while the entire admitted row is unchanged.

        Target choice belongs to the caller, not this generic registry. An exact
        JSON snapshot fences concurrent BYOC, lifecycle and identity changes before
        clearing cloud coordinates. This never inserts a row or claims resources.
        The model credential axis stays unchanged unless explicitly supplied.
        """
        normalized = str(user_id or "").strip()
        if (
            not normalized
            or not isinstance(expected_row, dict)
            or expected_row.get("user_id") != normalized
            or not isinstance(expected_row.get("hushh_id"), str)
            or not expected_row["hushh_id"]
        ):
            return False
        response = await asyncio.to_thread(
            self._db().execute_raw,
            "UPDATE public.personal_agent_registry AS current SET "
            "deployment_target=:target,user_cloud_project=NULL,user_cloud_region=NULL,"
            "user_cloud_bootstrap_sa=NULL,user_cloud_authorized_at=NULL,"
            "model_credential_mode=COALESCE(:model,current.model_credential_mode),"
            "updated_at=clock_timestamp() "
            "WHERE current.user_id=:owner AND current.hushh_id=:hushh_id "
            "AND to_jsonb(current)=CAST(:expected AS jsonb) RETURNING current.user_id",
            {
                "owner": normalized,
                "hushh_id": expected_row["hushh_id"],
                "target": deployment_target,
                "model": model_credential_mode or None,
                "expected": json.dumps(expected_row),
            },
        )
        return bool(response.data or [])

    async def begin_migration(self, user_id: str) -> bool:
        """Freeze this row: its pod is about to have its log exported.

        CONDITIONAL on the row being ``provisioned``, so a pod that is still
        standing up, already failed, or already migrating cannot be frozen out
        from under whatever is happening to it. Zero rows matched returns False,
        which the caller reports as "not ready to move" rather than proceeding.

        The freeze is what makes the export's single-writer assumption true:
        every writer path reads ``migrating`` as a refusal -- the relay declines
        turns and ticks, the retry sweep skips the row, and liveness suspends
        judgement rather than reading a deliberate silence as a fault.

        The status is the ONLY thing that changes. The HusshID, the pod key, the
        host coordinates and the cloud record all stay exactly as they are,
        because every one of them is still true and the rollback is a status
        write back to ``provisioned``.
        """
        normalized = str(user_id or "").strip()
        if not normalized:
            return False
        response = await asyncio.to_thread(
            lambda: (
                self._db()
                .table(_REGISTRY)
                .update(
                    {"status": "migrating", "updated_at": datetime.now(timezone.utc).isoformat()}
                )
                .eq("user_id", normalized)
                .eq("status", "provisioned")
                .execute()
            )
        )
        return bool(response.data or [])

    async def end_migration(self, user_id: str, *, status: str = "provisioned") -> bool:
        """Unfreeze. The rollback for every pre-switch failure.

        CONDITIONAL on the row still being ``migrating``, so a job that died and
        was superseded cannot reach back and unfreeze a row a newer attempt now
        owns.

        Defaults to ``provisioned`` because that is what the row WAS: until the
        switch-over the source pod is untouched, so the honest recovery from any
        failure before it is to put the row back exactly where it started.
        """
        normalized = str(user_id or "").strip()
        if not normalized:
            return False
        response = await asyncio.to_thread(
            lambda: (
                self._db()
                .table(_REGISTRY)
                .update({"status": status, "updated_at": datetime.now(timezone.utc).isoformat()})
                .eq("user_id", normalized)
                .eq("status", "migrating")
                .execute()
            )
        )
        return bool(response.data or [])

    async def mark_needs_reinit(self, user_id: str, *, observed: Optional[dict]) -> bool:
        """The recorded host is CONFIRMED gone (the user deleted the project/service).

        Two writes, together: flip status to ``needs_reinit`` AND clear
        ``user_cloud_authorized_at``. Clearing the authorization is the load-bearing
        half -- it is otherwise sticky forever, so ``is_ready_to_provision`` stays
        True and ``/managed/select`` keeps scheduling a pod into a project that no
        longer exists (the compounding bug the reachability gate exists to end). The
        HusshID and the identity are untouched: reinit re-authorizes a project and
        adopts the same agent; it never re-mints. Only a CONFIRMED-gone verdict may
        call this -- a transient probe blip must not (pod_wake defaults to waking).
        The pre-probe snapshot must still match. A newer authorization, host or
        lifecycle transition wins; this writer never replaces it with an old verdict.
        In-progress and suspended lifecycle states cannot be reinitialized here.
        """
        from hushh_mcp.services.pod_adoption import has_hosted_evidence

        if has_hosted_evidence(observed):
            return False
        normalized = str(user_id or "").strip()
        snapshot = registry_host_snapshot(observed)
        if (
            not normalized
            or snapshot is None
            or snapshot["user_id"] != normalized
            or not snapshot["updated_at"]
            or snapshot["status"]
            not in (
                "pending",
                "unprovisioned",
                "provisioned",
                "provisioning_failed",
                "needs_reinit",
            )
        ):
            return False
        data = {
            "status": "needs_reinit",
            "user_cloud_authorized_at": None,
            "updated_at": datetime.now(timezone.utc).isoformat(),
        }

        def _update_reinit():
            query = self._db().table(_REGISTRY).update(data)
            for key, value in snapshot.items():
                query = query.is_(key, None) if value is None else query.eq(key, value)
            return query.execute()

        response = await asyncio.to_thread(_update_reinit)
        return bool(response.data or [])

    async def restore_confirmed_managed_host(self, *, owner: str, observed: dict) -> bool:
        """Restore only a previously admitted, independently verified same host."""
        from hushh_mcp.services.hosted_pod_adoption import restore_retained_host

        return await asyncio.to_thread(
            restore_retained_host, self._db(), owner=owner, observed=observed
        )

    async def mark_provisioning_failed(
        self, *, user_id: str, reason: str, detail: str = ""
    ) -> bool:
        """A 'connecting' row past its handshake deadline is recorded as failed.

        CONDITIONAL on the row still being 'connecting' so a key attach that lands
        between the sweep's read and this write wins the race (0 rows matched ->
        False). Same direct-UPDATE shape as ``mark_needs_reinit``; no new status
        value, so the status vocabulary is untouched. The failure marker rides
        ``backend_metadata`` (merged in Python -- a JSONB update replaces the whole
        column) and is only ever read for provisioning_failed rows, so a later
        resurrection by a slow key attach leaves it inert.
        """
        normalized = str(user_id or "").strip()
        if not normalized:
            return False
        row = await self.get(normalized)
        if not row or str(row.get("status") or "") != "connecting":
            return False
        now = datetime.now(timezone.utc).isoformat()
        metadata = dict(row.get("backend_metadata") or {})
        metadata["failure"] = {
            "code": reason,
            "detail": " ".join(str(detail).split())[:200],
            "at": now,
        }
        response = await asyncio.to_thread(
            lambda: (
                self._db()
                .table(_REGISTRY)
                .update(
                    {
                        "status": "provisioning_failed",
                        "backend_metadata": metadata,
                        "updated_at": now,
                    }
                )
                .eq("user_id", normalized)
                .eq("status", "connecting")
                .execute()
            )
        )
        if not (response.data or []):
            return False
        # Same funnel as upsert: the journey trace must record the terminal verdict,
        # and `append` cannot raise into this path by contract.
        from hushh_mcp.services.pod_lifecycle_log import append  # noqa: PLC0415

        await append(
            normalized,
            stage="failed",
            registry_status="provisioning_failed",
            event="terminal",
            hushh_id=str(row.get("hushh_id") or "") or None,
            reason=reason,
        )
        return True

    async def fetch_fleet_inventory(self) -> list[dict]:
        """Complete host-claim snapshot for the report-only fleet reconciler.

        Current, standby and unresolved migration claims share one SQL statement
        and database snapshot, without a liveness filter or implicit page limit.
        Missing claim stores refuse the report. Cloud inventory is a separate
        observation, not an atomic join. Retained snapshots are expanded by the
        classifier; this read grants no deletion authority.
        """
        from hushh_mcp.services.pod_fleet_claims import FLEET_CLAIMS_SQL  # noqa: PLC0415

        response = await asyncio.to_thread(self._db().execute_raw, FLEET_CLAIMS_SQL, {})
        if not isinstance(response.data, list):
            raise ValueError("Fleet registry inventory unavailable")
        return response.data

    async def fetch_liveness_candidates(self, *, limit: int = 200) -> list[dict]:
        """Rows that own (or are standing up) a host, for the liveness sweep to judge.

        Returns the candidates and nothing more -- no cutoff arithmetic, no staleness
        verdict. Which of these is actually stale depends on the per-row
        ``liveness_mode`` and on separate warm/economy thresholds, and that policy
        belongs to the evaluator, not to a query. Pushing a single cutoff into SQL
        here is exactly the shortcut that would apply the warm rule to the economy
        tier and start waking sleeping pods.
        """
        response = await asyncio.to_thread(
            lambda: (
                self._db()
                .table(_REGISTRY)
                .select("*")
                .in_("status", list(_LIVENESS_CANDIDATE_STATUSES))
                .limit(limit)
                .execute()
            )
        )
        return list(response.data or [])

    async def fetch_stalled_agents(
        self,
        *,
        stalled_before: str,
        limit: int = 100,
        statuses: tuple[str, ...] = _STALLED_POD_STATUSES,
    ) -> list[dict]:
        """Rows whose provisioning never finished, for the reconcile sweep to retry.

        WHY *INACTIVITY* IS THE SIGNAL, NOT ROW AGE
        -------------------------------------------
        This docstring used to argue for ``created_at`` on the premise that
        ``updated_at`` "has no ``ON UPDATE`` trigger and this repo never writes it, so
        it equals ``created_at``". That premise is false and was false when it was
        written: :meth:`upsert` stamps ``updated_at`` on every call (see the comment
        there, which exists precisely so the onboarding surface can answer "how long
        has this been going"). The claim and its refutation sat 200 lines apart in one
        file, which is why nobody noticed.

        With the true premise, ``created_at`` is measurably worse. It measures the
        row's AGE, so a pod that transitioned thirty seconds ago is retried anyway
        once the row itself is old enough -- a spurious retry against a provision
        that is making progress, which is the one thing a retry sweep must not do.
        ``updated_at`` measures what the sweep actually means: nothing has happened
        since.

        The obvious worry does not apply. :meth:`record_heartbeat` deliberately does
        NOT touch ``updated_at`` (its docstring says why), so a pod that is stuck mid
        provision cannot hold itself out of this query by beating. Only a real
        lifecycle transition refreshes the clock, and a real transition is exactly
        the thing that should.

        ``connecting`` is deliberately NOT included. That row has a live host and is
        mid-handshake waiting for the pod's key; re-running provision against it
        would replace a running service. Its stall is owned by the pod's startup key
        push, not by this sweep.
        """
        response = await asyncio.to_thread(
            lambda: (
                self._db()
                .table(_REGISTRY)
                .select("user_id", "hushh_id", "status", "created_at")
                .in_("status", list(statuses))
                # Inactivity, not age. See the docstring: `upsert` stamps `updated_at` on
                # every lifecycle transition and `record_heartbeat` deliberately does not,
                # so this is "nothing has happened since" rather than "the row is old".
                .lt("updated_at", stalled_before)
                .limit(limit)
                .execute()
            )
        )
        return list(response.data or [])

    async def fetch_owner_rows(self, *, limit: int = 200) -> list[dict]:
        """Every registry row's owner, for the owner-existence sweep.

        No status filter on purpose: a row stuck at ``awaiting_agent_record`` or
        ``failed`` whose owner is gone is as orphaned as a ``provisioned`` one, and
        the substrate it may hold (a project, a bucket) bills the same.
        """
        response = await asyncio.to_thread(
            lambda: (
                self._db()
                .table(_REGISTRY)
                .select("user_id", "hushh_id", "status")
                .limit(limit)
                .execute()
            )
        )
        return list(response.data or [])

    async def fetch_custody_rewrap_candidates(
        self, *, after_hushh_id: str = "", limit: int = 100
    ) -> list[dict]:
        """One keyset page of provisioned pods for the hub custody re-wrap job.

        Ordered by ``hushh_id`` so a run can stop anywhere and resume from the last
        id it printed. Only the columns the job needs: who owns the pod (the AAD) and
        whether it is mid-erasure (skipped, never touched).
        """
        bounded = max(1, min(int(limit), 500))
        cursor = str(after_hushh_id or "")
        response = await asyncio.to_thread(
            lambda: (
                self._db()
                .table(_REGISTRY)
                .select("user_id", "hushh_id", "status", "backend_metadata")
                .eq("status", "provisioned")
                .gt("hushh_id", cursor)
                .order("hushh_id")
                .limit(bounded)
                .execute()
            )
        )
        return list(response.data or [])

    async def fetch_upgrade_candidates(self, *, limit: int = 200) -> list[dict]:
        """Every whole pod, with the metadata that says which image it runs.

        Only ``provisioned`` rows: a pod mid-handshake (``connecting``) or mid-retry
        is owned by another sweep, and replacing its revision underneath would race
        it. The caller decides staleness by comparing the row's recorded source image
        with the hub's current one -- a JSON comparison this client cannot express as
        a filter, and the fleet is small enough that the rows are cheaper than the
        abstraction.
        """
        response = await asyncio.to_thread(
            lambda: (
                self._db()
                .table(_REGISTRY)
                .select(
                    "user_id",
                    "hushh_id",
                    "status",
                    "backend",
                    "backend_metadata",
                    "deployment_target",
                    "external_agent_id",
                    "user_cloud_project",
                    "user_cloud_region",
                    "user_cloud_bootstrap_sa",
                    "user_cloud_authorized_at",
                )
                .eq("status", "provisioned")
                .limit(limit)
                .execute()
            )
        )
        return list(response.data or [])

    async def claim_image_upgrade(
        self,
        *,
        user_id: str,
        target_image: str,
        observed: Optional[dict],
        model_enablement_plan: Optional[dict] = None,
    ) -> Optional[str]:
        """Preserve the registry's atomic upgrade reservation/publication contract."""
        from hushh_mcp.services.personal_agent_upgrade_reservations import claim_image_upgrade

        return await claim_image_upgrade(
            self._db(),
            user_id=user_id,
            target_image=target_image,
            observed=observed,
            model_enablement_plan=model_enablement_plan,
        )

    async def record_image_upgrade(
        self,
        *,
        user_id: str,
        backend_metadata: dict,
        expected_lease: str,
        previous_metadata: dict,
        observed: Optional[dict],
        liveness_mode: Optional[str] = None,
        retain_lease: bool = False,
        require_unchanged_metadata: bool = False,
        model_credential_mode: Optional[str] = None,
    ) -> bool:
        """Preserve the registry's atomic upgrade reservation/publication contract."""
        from hushh_mcp.services.personal_agent_upgrade_reservations import record_image_upgrade

        return await record_image_upgrade(
            self._db(),
            user_id=user_id,
            backend_metadata=backend_metadata,
            expected_lease=expected_lease,
            previous_metadata=previous_metadata,
            observed=observed,
            liveness_mode=liveness_mode,
            retain_lease=retain_lease,
            require_unchanged_metadata=require_unchanged_metadata,
            model_credential_mode=model_credential_mode,
        )

    async def vm_image_upgrade_recovery(self, *, hushh_id: str, receipt: dict) -> dict | None:
        from hushh_mcp.services.personal_agent_upgrade_reservations import vm_image_upgrade_recovery

        return await vm_image_upgrade_recovery(self._db(), hushh_id=hushh_id, receipt=receipt)

    async def block_unattempted_vm_upgrade(
        self, *, owner: str, job: str, operation: str, attempt: str, binding: dict
    ) -> dict | None:
        from hushh_mcp.services.personal_agent_upgrade_reservations import (
            block_unattempted_vm_upgrade,
        )

        return await block_unattempted_vm_upgrade(
            self._db(), owner=owner, job=job, operation=operation, attempt=attempt, binding=binding
        )

    async def count_active_pods(self, *, exclude_user_id: Optional[str] = None) -> int:
        """How many rows currently hold (or are standing up) a pod. The cap's denominator.

        Read by ``PersonalAgentProvisioningService`` before it asks a backend to
        create a host, so the fleet cannot grow past ``PERSONAL_AGENT_MAX_PODS``.
        ``exclude_user_id`` leaves the caller's own row out, so a user who already
        has a pod is never blocked from re-provisioning by their own row.

        Uses the client's exact-count path (a ``COUNT(*)`` with ``LIMIT 0``, no row
        fetch). If a client cannot produce a count it falls back to the returned row
        length -- which may under-count, and under-counting only ever lets a
        provision through, never blocks one incorrectly.
        """

        def _count_pods():
            query = (
                self._db()
                .table(_REGISTRY)
                .select("user_id", count="exact")
                .in_("status", list(_ACTIVE_POD_STATUSES))
            )
            if (exclude_user_id or "").strip():
                query = query.neq("user_id", exclude_user_id)
            return query.limit(0).execute()

        response = await asyncio.to_thread(_count_pods)
        count = getattr(response, "count", None)
        return int(count) if count is not None else len(response.data or [])

    async def tombstone(
        self,
        *,
        hushh_id: Optional[str],
        external_agent_id: Optional[str],
        status: str,
        metadata: Optional[dict[str, Any]] = None,
    ) -> None:
        # Nothing to tombstone without an identity: deprovision reads the row
        # first, so an empty hushh_id means the row was already gone. Skipping
        # avoids empty-hushh_id audit noise on a missing-row / retried teardown.
        if not (hushh_id or "").strip():
            return
        data: dict[str, Any] = {
            "hushh_id": hushh_id,
            "external_agent_id": external_agent_id,
            "status": status,
        }
        # ``metadata`` names WHERE an unreclaimed orphan lives (project/region/target)
        # so a billing host stays reclaimable after the registry row is gone. A
        # missing column or uncertain write must fail: dropping recovery coordinates
        # would acknowledge an unusable receipt, and retrying an uncertain INSERT
        # with less information can also duplicate a write that already committed.
        clean_meta = {k: v for k, v in (metadata or {}).items() if v is not None}
        base = {k: v for k, v in data.items() if v is not None}
        payload = {**base, "metadata": clean_meta} if clean_meta else base
        await asyncio.to_thread(lambda: self._db().table(_TOMBSTONES).insert(payload).execute())

    async def delete(self, user_id: str) -> None:
        await asyncio.to_thread(
            lambda: self._db().table(_REGISTRY).delete().eq("user_id", user_id).execute()
        )

    async def latest_tombstone_for_project(
        self, project: str, *, status: Optional[str] = None
    ) -> Optional[dict]:
        """The newest tombstone whose metadata names ``project`` as the person's cloud.

        Account deletion uses this when the registry row is already gone (a pod deleted
        from the UI earlier): the byoc_setup_jobs row still knows the project, and the
        deprovision tombstone written at that time knows the hushh_id and bootstrap
        account, which is everything the substrate teardown needs. Filtering happens in
        Python so the JSON column needs no operator support from the client.
        """
        normalized = str(project or "").strip()
        if not normalized:
            return None

        def _query_tombstones():
            query = self._db().table(_TOMBSTONES).select("*")
            if status:
                query = query.eq("status", status)
            return query.execute()

        response = await asyncio.to_thread(_query_tombstones)
        rows = [dict(r) for r in (response.data or [])]
        matches = [
            r
            for r in rows
            if str((r.get("metadata") or {}).get("user_cloud_project") or "") == normalized
        ]
        if not matches:
            return None

        def _created(r: dict) -> str:
            return str(r.get("created_at") or "")

        matches.sort(key=_created, reverse=True)
        return matches[0]

    async def tombstone_exists(self, hushh_id: str, *, status: Optional[str] = None) -> bool:
        """Whether a deletion tombstone already exists for ``hushh_id``.

        Used by provisioning to skip a HusshID that belonged to a prior owner of a
        since-recycled phone (SECURITY-REVIEW.md L1) -- that caller wants ANY tombstone,
        so ``status`` defaults to None (unfiltered).

        With ``status`` set it scopes to one kind of tombstone. This is required for the
        substrate-orphan marker: deprovision always writes a ``deprovision_requested``
        tombstone for the same hushh_id, so an unscoped check would make the substrate
        tombstone either always skip or never write.
        """
        if not (hushh_id or "").strip():
            return False

        def _check_tombstone():
            query = self._db().table(_TOMBSTONES).select("id").eq("hushh_id", hushh_id)
            if status:
                query = query.eq("status", status)
            return query.limit(1).execute()

        response = await asyncio.to_thread(_check_tombstone)
        return bool(response.data)
