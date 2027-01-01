"""The pod's "I am alive" door.

Push, not poll, and the direction is the whole point. The hub cannot cheaply ask
every pod in the fleet whether it is up: the pods are ``internal``-ingress services
with no public binding, so each check is an authenticated round trip -- and on the
scale-to-zero tier the question itself WAKES the pod being asked, which means a
polling health check would bill the founder for the privilege of finding out that
idle pods are idle. A pod reporting in costs one small request from a process that
is already running, and its silence is then real evidence rather than an artifact of
the hub's own timeout.

Authentication is pod-identity ONLY. Unlike the prompt route, there is no
consent-token fallback here, because there is no legitimate non-pod caller: a
person's browser has no reason to claim their agent is alive. Anything that is not
a verified pod gets 401 and writes nothing.

What a heartbeat is allowed to assert
-------------------------------------
Only that the pod bearing this HusshID is running -- plus, since 2026-09-03, WHICH
build it runs. There is deliberately no self-reported "status": "healthy" field to
trust, because a pod sick enough to lie about its health is exactly the pod whose
self-report is worthless. The fact recorded is the arrival of the beat itself, which
the pod cannot fake by being broken.

That argument does not extend to the image tag, and the difference is why the body
is read at all now: a health claim is unfalsifiable, an image tag is checkable
against the registry row. So the beat may carry ``imageTag`` / ``revision`` (bounded
strings, everything else ignored), recorded under ``backend_metadata.observed`` and
never on the deployed record -- see ``describe_pod_update``. It is the only signal
that says what is RUNNING rather than what was DEPLOYED, which is what makes an
update detectable honestly. Since 2026-10-04 it may also carry the image's
``aiSelection`` advert (``pod_capabilities.ai_selection_advert``), kept only in its
exact shape. Since 2026-12-23 it may carry ``ownerReceipts``: random ids, a kind and a
time for deleted memory, a stopped reply or a device's removed access.

The HusshID comes from the verified header, never from the body, so a pod cannot
report a heartbeat on behalf of another user's agent by asking to.

A beat also FINISHES PROVISIONING
---------------------------------
A pod's first beat is the only moment the hub reliably knows that pod is up and
warm. That is exactly the moment to collect its public key and move the row from
``connecting`` to ``provisioned``.

Before this, nothing drove that step. ``collect_pod_key_if_pending`` had one
caller -- a status read whose only client fires once on mount with no polling, on
a screen the AI-setup flow does not route to. The route's own comment claimed
"onboarding polls this endpoint"; that poller does not exist. So a created pod
sat at ``connecting`` indefinitely, and the person's agent was never finished.

The beat TRIGGERS the hub's own pull; it does not carry the key. That distinction
is the security property and it is not a detail. Every pod shares one service
account, so a pod's ID token proves "a hussh pod", never WHICH pod -- the HusshID
is the pod's own assertion. If a beat carried key material, a compromised pod
could claim another user's HusshID and register ITS key against that row, and
thereafter receive material wrapped to it. Because the beat only SELECTS a row,
and the key still comes from the URL the hub itself recorded at service creation,
a lying pod gains nothing: the hub fetches from the real pod and gets the real key.

It also fixes the cold-start problem in the pull. The 5s key fetch used to race a
container start; a pod that is beating has already booted, so the fetch lands on a
warm process.
"""

from __future__ import annotations

import asyncio
import logging
from typing import Any, Optional

from fastapi import APIRouter, Header, HTTPException, Request

from api.routes.one.pod_capabilities import ai_selection_advert, connectors_advert
from api.routes.one.pod_identity_auth import verify_pod_request
from hushh_mcp.runtime_settings import personal_agent_enabled
from hushh_mcp.services.personal_agent_registry_repo import PersonalAgentRegistryRepo
from hushh_mcp.services.pod_binding_contract import sanitize_pod_capabilities
from hushh_mcp.services.pod_external_ingress_admission import admit_external_ingress_if_due

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/one/pod", tags=["personal-agent"])

# The one status that is waiting on a key. Matches pod_key_collector's own
# _COLLECTABLE_STATUS: `provisioning` has no host yet and `provisioned` already has
# a key, so a fetch for either would be work with no possible effect.
_AWAITING_KEY = "connecting"


async def record_pod_heartbeat(
    request: Request,
    authorization: Optional[str],
    *,
    registry: Optional[PersonalAgentRegistryRepo] = None,
    collector: Any = None,
    admitter: Any = None,
) -> dict:
    """Testable core: verify the pod, stamp the beat, finish provisioning if due."""
    if not personal_agent_enabled():
        raise HTTPException(status_code=404, detail="personal agent is not available")

    verified = await verify_pod_request(request, authorization)
    if verified is None:
        # One shape for every rejection -- flag off, bad token, bad signature, wrong
        # service account, missing header -- so this is not an oracle for which of
        # those applies.
        raise HTTPException(status_code=401, detail="pod identity required")
    hushh_id = verified.hushh_id

    repo = registry or PersonalAgentRegistryRepo()
    row = await repo.record_heartbeat(hushh_id=hushh_id, observed=await _read_self_report(request))
    if not row:
        # A pod is running and reporting for a HusshID the registry does not have.
        # That is an ORPHAN: billable compute nobody's row points at, which is
        # precisely the condition a fleet-cost audit needs to see. Answer 404 (the
        # beat was not recorded) and log it loudly rather than returning 200 and
        # letting a running-but-unknown pod look like a healthy one.
        logger.warning("pod_heartbeat.orphan hushh_id=%s", hushh_id)
        raise HTTPException(status_code=404, detail="no registry row for this pod")

    result = {"recorded": True, "status": await _finish_provisioning(row, collector=collector)}
    # A pod beating is up and warm: the moment to verify public-by-construction
    # ingress for owner-direct chat. Bounded, never raises, and a no-op unless due.
    await (admitter or admit_external_ingress_if_due)(row)
    from hushh_mcp.services.owner_direct_widen import schedule_widen_if_due

    schedule_widen_if_due(str(row.get("user_id") or ""), row=row)
    # THE TOMBSTONE COURIER. An owner who revoked a device while their pod was
    # unreachable left a signed intent with the hub; the beat is the one moment the
    # pod reliably reaches the hub, so it collects them here and reports back which
    # it applied. The hub verifies nothing on this leg and the pod trusts nothing
    # from this leg: the intent is owner-signed and the pod checks it against its
    # own trust record. Absent when there is nothing pending, so a bodyless beat
    # from an older image sees exactly the answer it always saw.
    pending = await _collect_pending_tombstones(request, repo, row, hushh_id=hushh_id)
    if pending:
        result["pendingTombstones"] = pending
    revocations = await _consent_revocations(request, repo, row, verified)
    if revocations is not None:
        result["consentRevocations"] = revocations
    stored = await _store_owner_receipts(request, repo, row, verified)
    if stored:
        result["storedReceipts"] = stored
    return result


#: A slow ledger must not hold back the revocations in the same answer.
_RECEIPTS_SECONDS = 3.0


async def _store_owner_receipts(request: Request, repo: Any, row: dict, verified: Any) -> list[str]:
    """Keep the owner's receipts this beat carries. Returns the ids the ledger holds.

    Only the owner's own signed, serving primary may report them, and the owner is the
    one its registry row names. Anything not returned stays in the pod for a later beat.
    """
    from hushh_mcp.services.pod_access_audit import (
        resolve_serving_owner_hushh_id,
        store_owner_receipts,
    )

    if not verified.signed or verified.standby or row.get("pod_signing_key_id") != verified.key_id:
        return []
    owner = str(row.get("user_id") or "")
    try:
        receipts = (await request.json()).get("ownerReceipts")
        if not receipts:
            return []
        async with asyncio.timeout(_RECEIPTS_SECONDS):
            if await resolve_serving_owner_hushh_id(owner, registry=repo) != verified.hushh_id:
                return []
            stored: list[str] = await store_owner_receipts(owner, receipts)
            return stored
    except Exception as exc:  # noqa: BLE001 - a beat never fails on a receipt
        logger.warning("pod_heartbeat.receipts_not_stored err=%s", type(exc).__name__)
        return []


async def _consent_revocations(request: Request, repo: Any, row: dict, verified: Any) -> Any:
    """Metadata only, for the current signed primary and its held incarnation.

    The signed epoch is the pod's claim, not workload attestation. The recipient
    checks it against its current storage lease before installing or using it.
    Missing keys/ledger evidence leaves the previous snapshot to expire closed.
    """
    if not verified.signed or verified.standby:
        return None
    from hushh_mcp.services.compute_backend import is_owner_cloud_target
    from hushh_mcp.services.pod_access_audit import resolve_serving_owner_hushh_id
    from hushh_mcp.services.pod_consent_revocation import (
        RevocationBinding,
        build_consent_revocation_list,
    )
    from hushh_mcp.services.pod_session_authority import expected_environment

    try:
        payload = await request.json()
        binding = RevocationBinding.from_mapping(payload.get("consentIncarnation"))
        if (
            binding.hushh_id != verified.hushh_id
            or binding.environment != expected_environment()
            or binding.pod_key_id != row.get("pod_key_id")
            or row.get("pod_signing_key_id") != verified.key_id
            or row.get("status") != "provisioned"
            or not row.get("external_agent_id")
            or not row.get("user_id")
            or not is_owner_cloud_target(row.get("deployment_target"))
        ):
            return None
        owner = str(row["user_id"])
        if await resolve_serving_owner_hushh_id(owner, registry=repo) != verified.hushh_id:
            return None
        signed = await build_consent_revocation_list(owner, verified.hushh_id, binding=binding)
        current = await repo.get_by_hushh_id(verified.hushh_id)
        # The signing query can yield: replacement, erasure or placement changes
        # must not deliver the old primary's snapshot after that boundary.
        if not current or any(
            current.get(field) != row.get(field)
            for field in (
                "user_id",
                "status",
                "deployment_target",
                "pod_key_id",
                "pod_signing_key_id",
                "external_agent_id",
                "placement_epoch",
            )
        ):
            return None
        if await resolve_serving_owner_hushh_id(owner, registry=repo) != verified.hushh_id:
            return None
        return signed
    except Exception as exc:  # noqa: BLE001 - optional metadata must not kill the beat
        logger.info("pod_heartbeat.revocations_unavailable reason=%s", type(exc).__name__)
        return None


async def _collect_pending_tombstones(
    request: Request, repo: Any, row: dict, *, hushh_id: str
) -> list[dict]:
    """Clear what the pod says it applied, then return what is still waiting."""
    applied = await _read_applied_tombstones(request)
    clear = getattr(repo, "clear_pending_tombstones", None)
    if applied and callable(clear):
        try:
            await clear(hushh_id=hushh_id, intent_ids=applied)
        except Exception as exc:  # noqa: BLE001 - a beat never fails on bookkeeping
            logger.warning("pod_heartbeat.tombstone_clear_failed err=%s", type(exc).__name__)
    metadata = row.get("backend_metadata") if isinstance(row, dict) else None
    pending = metadata.get("pendingTombstones") if isinstance(metadata, dict) else None
    if not isinstance(pending, list):
        return []
    applied_ids = set(applied)
    return [
        entry
        for entry in pending
        if isinstance(entry, dict)
        and isinstance(entry.get("intent"), dict)
        and str(entry["intent"].get("intentId") or "") not in applied_ids
    ][:_MAX_PENDING_TOMBSTONES]


_MAX_PENDING_TOMBSTONES = 32


async def _read_applied_tombstones(request: Request) -> list[str]:
    """Intent ids the pod reports applied. Bounded, strings only, never raises."""
    try:
        payload = await request.json()
    except Exception:  # noqa: BLE001 - bodyless or non-JSON beats are ordinary
        return []
    if not isinstance(payload, dict):
        return []
    applied = payload.get("appliedTombstones")
    if not isinstance(applied, list):
        return []
    return [str(item)[:128] for item in applied[:_MAX_PENDING_TOMBSTONES] if isinstance(item, str)]


_SELF_REPORT_FIELDS = ("imageTag", "revision", "memoryBankEngine")
_SELF_REPORT_MAX_LEN = 128


async def _read_self_report(request: Request) -> Optional[dict]:
    """The pod's build self-report, or None. Never raises, never trusts shape.

    Bodyless beats (every pod built before the tag was baked) stay valid; a body
    that is not a JSON object is treated as absent, not as an error, because a
    liveness report must not fail on the optional part.
    """
    try:
        payload = await request.json()
    except Exception:  # noqa: BLE001 - empty or non-JSON body is the common case
        return None
    if not isinstance(payload, dict):
        return None
    report: dict[str, Any] = {
        key: str(payload[key]).strip()[:_SELF_REPORT_MAX_LEN]
        for key in _SELF_REPORT_FIELDS
        if isinstance(payload.get(key), str) and payload[key].strip()
    }
    # Which "Bring your own AI" providers the running image supports: checkable like
    # the tag (an image either carries the code or not), and kept only in its exact
    # shape, so the owner's status can offer an update to an image that says nothing.
    advert = ai_selection_advert(payload.get("aiSelection"))
    if advert is not None:
        report["aiSelection"] = advert
    connectors = connectors_advert(payload.get("connectors"))
    if connectors is not None:
        report["connectors"] = connectors
    pod_capabilities = sanitize_pod_capabilities(payload.get("podCapabilities"))
    if pod_capabilities is not None:
        report["podCapabilities"] = pod_capabilities
    return report or None


async def _finish_provisioning(row: dict, *, collector: Any = None) -> str:
    """Collect the pod's key if this row is still waiting on one.

    Runs INLINE rather than as a background task. A fire-and-forget here would be
    the same mistake that stranded these rows in the first place: the hub throttles
    CPU between requests, so a task scheduled after the response returns may never
    meaningfully run. Inline costs at most one bounded fetch, and only while the row
    is ``connecting`` -- a provisioned pod's every-60s beat does no extra work at all.

    Never raises. A pod's liveness report must not fail because provisioning could
    not be finished on this particular beat; the next beat is 60 seconds away and
    the row is already in the honest state for it.
    """
    status_now = str(row.get("status") or "").strip()
    if status_now != _AWAITING_KEY:
        return status_now

    collect = collector
    if collect is None:
        from hushh_mcp.services.pod_key_collector import (  # noqa: PLC0415
            collect_pod_key_if_pending,
        )

        collect = collect_pod_key_if_pending

    try:
        new_status = await collect(row)
    except Exception as exc:  # noqa: BLE001 - a beat must never fail on this
        # THE most important failure of the onboarding journey: the host exists
        # and the handshake that would make it usable did not happen. The class
        # name alone (`err=ClientResponseError`) names neither the pod nor the
        # reason, which is what this line said the last time an operator needed
        # it -- the format is pinned by test_journey_is_traceable, and this beat
        # became the PRIMARY collection site when the status GET went pure.
        detail = " ".join(str(exc).split())[:300] or "<no detail>"
        logger.warning(
            "personal_agent.key_collection_failed hushh_id=%s service=%s err=%s detail=%s",
            (row or {}).get("hushh_id") or "<none>",
            (row or {}).get("external_agent_id") or "<none>",
            type(exc).__name__,
            detail,
        )
        return status_now

    if new_status:
        logger.info("pod_heartbeat.provisioning_finished status=%s", new_status)
        return str(new_status)
    return status_now


@router.post("/heartbeat")
async def pod_heartbeat_route(
    request: Request,
    authorization: Optional[str] = Header(default=None),
) -> dict:
    """A pod reports that it is alive."""
    return await record_pod_heartbeat(request, authorization)
