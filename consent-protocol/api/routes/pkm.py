# consent-protocol/api/routes/pkm.py
"""
Personal Knowledge Model API routes.

Canonical API surface for PKM.
"""

import hashlib
import logging
import os
import time
from copy import deepcopy
from typing import Literal

from fastapi import (
    APIRouter,
    BackgroundTasks,
    Body,
    Depends,
    Header,
    HTTPException,
    Path,
    Query,
    status,
)
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from api.middleware import require_firebase_auth, require_vault_owner_token
from api.routes.pkm_routes_shared import (
    DeleteDomainRequest,
    DeleteDomainResponse,
    DomainDataResponse,
    DomainManifestResponse,
    DomainRegistryResponse,
    PersonalKnowledgeModelMetadataResponse,
    PkmDeviceSyncResponse,
    PkmUpgradeStatusResponse,
    ReconcilePkmResponse,
    StartOrResumeUpgradeRequest,
    StockContextRequest,
    StockContextResponse,
    StoreDomainRequest,
    StoreDomainResponse,
    UpdateUpgradeRunRequest,
    UpdateUpgradeStepRequest,
    UserScopesResponse,
    _UserId,
    _validated_segment_ids,
)
from api.routes.pkm_routes_shared import (
    complete_upgrade_run as _complete_upgrade_run,
)
from api.routes.pkm_routes_shared import (
    delete_domain_data as _delete_domain_data,
)
from api.routes.pkm_routes_shared import (
    delete_domain_data_confirmed as _delete_domain_data_confirmed,
)
from api.routes.pkm_routes_shared import (
    fail_upgrade_run as _fail_upgrade_run,
)
from api.routes.pkm_routes_shared import (
    get_device_sync_events as _get_device_sync_events,
)
from api.routes.pkm_routes_shared import (
    get_domain_data as _get_domain_data,
)
from api.routes.pkm_routes_shared import (
    get_domain_manifest as _get_domain_manifest,
)
from api.routes.pkm_routes_shared import (
    get_domain_registry as _get_domain_registry,
)
from api.routes.pkm_routes_shared import (
    get_encrypted_data as _get_encrypted_data,
)
from api.routes.pkm_routes_shared import (
    get_metadata as _get_metadata,
)
from api.routes.pkm_routes_shared import (
    get_stock_context as _get_stock_context,
)
from api.routes.pkm_routes_shared import (
    get_upgrade_status as _get_upgrade_status,
)
from api.routes.pkm_routes_shared import (
    get_user_scopes as _get_user_scopes,
)
from api.routes.pkm_routes_shared import (
    reconcile_pkm_index as _reconcile_pkm_index,
)
from api.routes.pkm_routes_shared import (
    start_or_resume_upgrade as _start_or_resume_upgrade,
)
from api.routes.pkm_routes_shared import (
    store_domain as _store_domain,
)
from api.routes.pkm_routes_shared import (
    update_upgrade_run_status as _update_upgrade_run_status,
)
from api.routes.pkm_routes_shared import (
    update_upgrade_step as _update_upgrade_step,
)
from api.routes.pkm_routes_shared import (
    validate_store_domain as _validate_store_domain,
)
from hushh_mcp.pricing import SlicePricingInput, compute_suggested_price
from hushh_mcp.services.chat_memory_manager import (
    RewriteMemoryRequest,
    RewriteMemoryResponse,
    rewrite_chat_memory,
)
from hushh_mcp.services.domain_contracts import validate_dynamic_top_level_domain
from hushh_mcp.services.owner_placement_guard import hub_content_owner
from hushh_mcp.services.personal_knowledge_model_service import get_pkm_service
from hushh_mcp.services.pkm_agent_lab_service import get_pkm_agent_lab_service
from hushh_mcp.services.pkm_mutation_contracts import (
    PKM_MAX_AFFECTED_SHARING_IDS,
)
from hushh_mcp.services.pkm_preparation_contracts import (
    MEMORY_PROPOSAL_OUTCOME_LOG,
    PKMAgentLabStructureRequest,
    PKMAgentLabStructureResponse,
    memory_proposal_outcome_args,
)

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api/pkm", tags=["pkm"])


async def require_pkm_metadata_access(
    background_tasks: BackgroundTasks,
    authorization: str | None = Header(
        None,
        description="Bearer Firebase ID token or VAULT_OWNER token for PKM metadata access",
    ),
) -> dict:
    if not authorization:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Missing Authorization header",
        )

    if authorization.startswith("Bearer HCT:"):
        token_data = await require_vault_owner_token(
            authorization=authorization,
            hushh_consent=None,
        )
        return {"user_id": token_data.get("user_id"), "auth_type": "vault_owner"}

    # Explicitly pass the injected background dispatcher and the token
    firebase_uid = await require_firebase_auth(
        background_tasks=background_tasks, authorization=authorization
    )
    return {"user_id": firebase_uid, "auth_type": "firebase"}


class PKMMutationSharingImpactResponse(BaseModel):
    active_recipient_count: int = Field(ge=0)
    recipient_labels: list[str] = Field(default_factory=list, max_length=100)
    enters_next_export_revision: bool = False
    summary: str = Field(min_length=1, max_length=512)
    affected_grant_ids: list[str] = Field(
        default_factory=list, max_length=PKM_MAX_AFFECTED_SHARING_IDS
    )
    affected_export_ids: list[str] = Field(
        default_factory=list, max_length=PKM_MAX_AFFECTED_SHARING_IDS
    )


class PKMCommitLookupEntry(BaseModel):
    domain: str = Field(min_length=1, max_length=64)
    plan_id: str = Field(min_length=16, max_length=140, pattern=r"^pkm_[A-Za-z0-9_-]{12,128}$")


class PKMCommitLookupRequest(BaseModel):
    user_id: str = Field(min_length=1, max_length=128)
    commits: list[PKMCommitLookupEntry] = Field(min_length=1, max_length=64)


class PKMCommitLookupResult(BaseModel):
    exists: bool
    data_version: int | None = None


class PKMCommitLookupResponse(BaseModel):
    commits: list[PKMCommitLookupResult]


@router.post("/store-domain", response_model=StoreDomainResponse)
async def store_domain(
    request: StoreDomainRequest,
    token_data: dict = Depends(require_vault_owner_token),
):
    return await _store_domain(request, token_data)


@router.post("/store-domain/validate", response_model=StoreDomainResponse)
async def validate_store_domain(
    payload: dict = Body(...),
    token_data: dict = Depends(require_vault_owner_token),
):
    return await _validate_store_domain(payload, token_data)


@router.get("/data/{user_id}", response_model=dict)
async def get_encrypted_data(
    user_id: str = Path(..., max_length=128),
    token_data: dict = Depends(require_vault_owner_token),
):
    return await _get_encrypted_data(user_id, token_data)


@router.get("/domain-data/{user_id}/{domain}", response_model=DomainDataResponse)
async def get_domain_data(
    user_id: str = Path(..., max_length=128),
    domain: str = Path(..., max_length=64),
    segment_ids: list[str] | None = Depends(_validated_segment_ids),
    token_data: dict = Depends(require_vault_owner_token),
):
    return await _get_domain_data(user_id, domain, segment_ids, token_data)


@router.get("/manifest/{user_id}/{domain}", response_model=DomainManifestResponse)
async def get_domain_manifest(
    user_id: str = Path(..., max_length=128),
    domain: str = Path(..., max_length=64),
    token_data: dict = Depends(require_vault_owner_token),
):
    return await _get_domain_manifest(user_id, domain, token_data)


@router.post("/commits/lookup", response_model=PKMCommitLookupResponse)
async def lookup_pkm_commits(
    request: PKMCommitLookupRequest,
    token_data: dict = Depends(require_vault_owner_token),
):
    """Whether the owner's own writes already committed, in request order.

    A device that sent a write and lost the connection before the answer
    arrived asks here instead of guessing. Owner-scoped: the commit id is
    derived from the token's user, so no other owner's write can be named.
    The answer is existence and the committed revision, nothing else.
    """
    if token_data.get("user_id") != request.user_id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Token user_id does not match request user_id",
        )
    results = await get_pkm_service().find_mutation_commits(
        user_id=request.user_id,
        commits=[(entry.domain, entry.plan_id) for entry in request.commits],
    )
    return PKMCommitLookupResponse(commits=[PKMCommitLookupResult(**result) for result in results])


@router.get(
    "/memory/mutation-impact/{user_id}/{domain}",
    response_model=PKMMutationSharingImpactResponse,
)
async def get_pkm_mutation_sharing_impact(
    user_id: str = Path(..., min_length=1, max_length=128),
    domain: str = Path(..., min_length=1, max_length=64),
    scope_path: str = Query(..., min_length=1, max_length=256),
    token_data: dict = Depends(require_vault_owner_token),
):
    if token_data.get("user_id") != user_id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Token user_id does not match request user_id",
        )
    try:
        canonical_domain = validate_dynamic_top_level_domain(domain, allow_internal=True)
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail={"code": "PKM_DOMAIN_INVALID", "message": str(exc)},
        ) from exc
    normalized_scope = scope_path.strip().split(".", 1)[0]
    if not normalized_scope:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail={"code": "PKM_SCOPE_INVALID", "message": "A reviewable scope is required."},
        )
    try:
        return await get_pkm_service().get_mutation_sharing_impact(
            user_id=user_id,
            domain=canonical_domain,
            scope_path=normalized_scope,
        )
    except Exception as exc:
        logger.warning("PKM mutation-impact preflight unavailable: %s", type(exc).__name__)
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail={
                "code": "PKM_SHARING_IMPACT_UNAVAILABLE",
                "message": "Current recipients could not be verified. Try again.",
            },
        ) from exc


@router.delete("/domain-data/{user_id}/{domain}", response_model=DeleteDomainResponse)
async def delete_domain_data(
    user_id: str = Path(..., max_length=128),
    domain: str = Path(..., max_length=64),
    token_data: dict = Depends(require_vault_owner_token),
):
    return await _delete_domain_data(user_id, domain, token_data)


@router.post("/delete-domain", response_model=DeleteDomainResponse)
async def delete_domain_data_confirmed(
    request: DeleteDomainRequest,
    token_data: dict = Depends(require_vault_owner_token),
):
    return await _delete_domain_data_confirmed(request, token_data)


@router.get("/device-sync/{user_id}", response_model=PkmDeviceSyncResponse)
async def get_device_sync_events(
    user_id: str = Path(..., max_length=128),
    after_cursor: int = Query(default=0, ge=0),
    limit: int = Query(default=100, ge=1, le=500),
    token_data: dict = Depends(require_vault_owner_token),
):
    return await _get_device_sync_events(
        user_id,
        after_cursor,
        limit,
        token_data,
    )


@router.post("/reconcile/{user_id}", response_model=ReconcilePkmResponse)
async def reconcile_pkm_index(
    user_id: _UserId,
    token_data: dict = Depends(require_vault_owner_token),
):
    return await _reconcile_pkm_index(user_id, token_data)


@router.get("/metadata/{user_id}", response_model=PersonalKnowledgeModelMetadataResponse)
async def get_metadata(
    user_id: _UserId,
    token_data: dict = Depends(require_pkm_metadata_access),
):
    return await _get_metadata(user_id, token_data)


@router.get("/upgrade/status/{user_id}", response_model=PkmUpgradeStatusResponse)
async def get_upgrade_status(
    user_id: _UserId,
    token_data: dict = Depends(require_vault_owner_token),
):
    return await _get_upgrade_status(user_id, token_data)


@router.post("/upgrade/start-or-resume", response_model=PkmUpgradeStatusResponse)
async def start_or_resume_upgrade(
    request: StartOrResumeUpgradeRequest,
    token_data: dict = Depends(require_vault_owner_token),
):
    return await _start_or_resume_upgrade(request, token_data)


@router.post("/upgrade/runs/{run_id}/status", response_model=PkmUpgradeStatusResponse)
async def update_upgrade_run_status(
    request: UpdateUpgradeRunRequest,
    run_id: str = Path(..., min_length=1, max_length=128),
    token_data: dict = Depends(require_vault_owner_token),
):
    return await _update_upgrade_run_status(run_id, request, token_data)


@router.post("/upgrade/runs/{run_id}/steps/{domain}", response_model=PkmUpgradeStatusResponse)
async def update_upgrade_step(
    request: UpdateUpgradeStepRequest,
    run_id: str = Path(..., min_length=1, max_length=128),
    domain: str = Path(..., min_length=1, max_length=200),
    token_data: dict = Depends(require_vault_owner_token),
):
    return await _update_upgrade_step(run_id, domain, request, token_data)


@router.post("/upgrade/runs/{run_id}/complete", response_model=PkmUpgradeStatusResponse)
async def complete_upgrade_run(
    request: StartOrResumeUpgradeRequest,
    run_id: str = Path(..., min_length=1, max_length=128),
    token_data: dict = Depends(require_vault_owner_token),
):
    return await _complete_upgrade_run(run_id, request, token_data)


@router.post("/upgrade/runs/{run_id}/fail", response_model=PkmUpgradeStatusResponse)
async def fail_upgrade_run(
    request: UpdateUpgradeRunRequest,
    run_id: str = Path(..., min_length=1, max_length=128),
    token_data: dict = Depends(require_vault_owner_token),
):
    return await _fail_upgrade_run(run_id, request, token_data)


@router.get("/domain-registry", response_model=DomainRegistryResponse)
async def get_domain_registry(
    token_data: dict = Depends(require_vault_owner_token),
):
    return await _get_domain_registry(token_data)


@router.get("/scopes/{user_id}", response_model=UserScopesResponse)
async def get_user_scopes(
    user_id: _UserId,
    token_data: dict = Depends(require_vault_owner_token),
):
    return await _get_user_scopes(user_id, token_data)


@router.post("/get-context", response_model=StockContextResponse)
async def get_stock_context(
    request: StockContextRequest,
    token_data: dict = Depends(hub_content_owner),
):
    return await _get_stock_context(request, token_data)


@router.post("/memory/rewrite", response_model=RewriteMemoryResponse)
async def rewrite_memory_document(
    request: RewriteMemoryRequest,
    token_data: dict = Depends(hub_content_owner),
):
    if token_data.get("user_id") != request.user_id:
        raise HTTPException(403, detail="Memory owner mismatch")
    try:
        result = await rewrite_chat_memory(request)
        return JSONResponse(result.model_dump(), headers={"Cache-Control": "private, no-store"})
    except Exception as exc:
        # The type only: a provider's text can contain private input.
        logger.warning("pkm.memory_rewrite_failed error=%s", type(exc.__cause__ or exc).__name__)
        raise HTTPException(503, detail="Memory rewrite unavailable") from None


async def _generate_pkm_memory_proposals(
    request: PKMAgentLabStructureRequest,
    token_data: dict,
    *,
    ingestion_id: str | None = None,
    chunk_index: int | None = None,
):
    if token_data.get("user_id") != request.user_id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Token user_id does not match request user_id",
        )
    safe_ingestion_id = (
        "".join(
            character
            for character in str(ingestion_id or "")
            if character.isalnum() or character in "-_"
        )[:96]
        or "none"
    )
    started_at = time.perf_counter()
    logger.info(
        "pkm.memory_proposal.started ingestion_id=%s chunk_index=%s message_chars=%s",
        safe_ingestion_id,
        chunk_index or 0,
        len(request.message),
    )
    service = get_pkm_agent_lab_service()
    try:
        payload = await service.generate_structure_preview(
            user_id=request.user_id,
            message=request.message,
            current_domains=request.current_domains,
            current_manifests=request.current_manifests,
            simulated_state=request.simulated_state,
            memory_profile=request.memory_profile,
            allow_identifier_processing=request.allow_identifier_processing,
            # Opaque binding only: no raw token enters the preview cache. A
            # new vault-owner credential cannot resume an earlier credential's
            # preparation; authorization and sharing impact still run afresh.
            continuation_scope=hashlib.sha256(token_data["token"].encode()).hexdigest()
            if isinstance(token_data.get("token"), str) and token_data["token"]
            else None,
        )
    except Exception:
        logger.exception(
            "pkm.memory_proposal.failed ingestion_id=%s chunk_index=%s message_chars=%s error_code=proposal_generation_failed",
            safe_ingestion_id,
            chunk_index or 0,
            len(request.message),
        )
        raise
    pkm_service = get_pkm_service()
    preview_cards = payload.get("preview_cards") or []
    total_active_recipients = 0
    sharing_impact_cache: dict[tuple[str, str], dict] = {}
    sharing_impact_cache_hits = 0
    sharing_impact_started_at = time.perf_counter()
    sharing_impact_calls = 0
    for card in preview_cards:
        if not isinstance(card, dict) or card.get("write_mode") == "do_not_save":
            continue
        raw_structure_decision = card.get("structure_decision")
        structure_decision: dict = (
            raw_structure_decision if isinstance(raw_structure_decision, dict) else {}
        )
        raw_manifest_draft = card.get("manifest_draft")
        manifest_draft: dict = raw_manifest_draft if isinstance(raw_manifest_draft, dict) else {}
        target_domain = str(
            manifest_draft.get("domain")
            or structure_decision.get("target_domain")
            or card.get("target_domain")
            or ""
        ).strip()
        target_scope = str(
            card.get("target_entity_scope")
            or card.get("primary_json_path")
            or next(iter(manifest_draft.get("top_level_scope_paths") or []), "profile")
        ).strip()
        target_scope = target_scope.split(".", 1)[0]
        if not target_domain or not target_scope:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail={
                    "code": "PKM_MUTATION_TARGET_UNRESOLVED",
                    "message": "The PKM structure agent did not produce a reviewable target.",
                },
            )
        impact_key = (target_domain.casefold(), target_scope.casefold())
        cached_impact = sharing_impact_cache.get(impact_key)
        if cached_impact is not None:
            sharing_impact = deepcopy(cached_impact)
            sharing_impact_cache_hits += 1
        else:
            try:
                sharing_impact = await pkm_service.get_mutation_sharing_impact(
                    user_id=request.user_id,
                    domain=target_domain,
                    scope_path=target_scope,
                )
            except Exception as exc:
                logger.warning("PKM sharing-impact lookup failed: %s", exc)
                raise HTTPException(
                    status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                    detail={
                        "code": "PKM_SHARING_IMPACT_UNAVAILABLE",
                        "message": "Current recipients could not be verified. Try the preview again.",
                    },
                ) from exc
            sharing_impact_cache[impact_key] = deepcopy(sharing_impact)
            sharing_impact_calls += 1
        card["sharing_impact"] = sharing_impact
        if (
            card.get("write_mode") == "can_save"
            and int(sharing_impact.get("active_recipient_count") or 0) > 0
        ):
            card["write_mode"] = "confirm_first"
            card["requires_confirmation"] = True
            card.setdefault("validation_hints", []).append("auto_save_blocked_by_active_recipients")
        total_active_recipients += int(sharing_impact.get("active_recipient_count") or 0)
    payload["preview_cards"] = preview_cards
    payload["preview_summary"] = {
        **(payload.get("preview_summary") or {}),
        "active_recipient_count": total_active_recipients,
    }
    performance = payload.get("performance")
    if not isinstance(performance, dict):
        performance = {}
    stage_latencies = performance.get("stage_latencies_ms")
    if not isinstance(stage_latencies, dict):
        stage_latencies = {}
    stage_latencies["sharing_impact_total"] = round(
        (time.perf_counter() - sharing_impact_started_at) * 1000,
        2,
    )
    performance["stage_latencies_ms"] = stage_latencies
    performance["sharing_impact_calls"] = sharing_impact_calls
    performance["sharing_impact_cache_hits"] = sharing_impact_cache_hits
    payload["performance"] = performance
    logger.info(
        "pkm.memory_proposal.completed ingestion_id=%s chunk_index=%s message_chars=%s card_count=%s duration_ms=%.2f",
        safe_ingestion_id,
        chunk_index or 0,
        len(request.message),
        len(preview_cards),
        (time.perf_counter() - started_at) * 1000,
    )
    return PKMAgentLabStructureResponse(**payload)


@router.post("/memory/proposals", response_model=PKMAgentLabStructureResponse)
async def propose_pkm_memory(
    request: PKMAgentLabStructureRequest,
    token_data: dict = Depends(hub_content_owner),
    x_pkm_ingestion_id: str | None = Header(default=None, alias="X-PKM-Ingestion-Id"),
    x_pkm_chunk_index: int | None = Header(default=None, alias="X-PKM-Chunk-Index"),
):
    """Product-safe alias over the existing review-before-save proposal pipeline."""
    started_at = time.perf_counter()
    status_code, error_code, proposal = 0, None, None
    try:
        proposal = await _generate_pkm_memory_proposals(
            request,
            token_data,
            ingestion_id=x_pkm_ingestion_id,
            chunk_index=x_pkm_chunk_index,
        )
        # An explicit failed-stage signal is not a semantic "nothing to save" decision. Keep the
        # developer-lab diagnostic contract; product consumers get a retryable failure, not 200.
        if not proposal.preview_cards and "preview_generation_failed" in (
            proposal.validation_hints or []
        ):
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail={
                    "code": "PKM_PROPOSAL_UNAVAILABLE",
                    "message": "That note could not be prepared. Nothing was saved. Please try again.",
                },
            )
        status_code = 200
        return proposal
    except HTTPException as exc:
        status_code = exc.status_code
        error_code = exc.detail.get("code") if isinstance(exc.detail, dict) else None
        raise
    except Exception:
        status_code = 500
        raise
    finally:
        # One content-free line per attempt, after this route's own 503 decision.
        logger.info(
            MEMORY_PROPOSAL_OUTCOME_LOG,
            *memory_proposal_outcome_args(
                route="hub",
                request=request,
                status_code=status_code,
                response=proposal,
                error_code=error_code,
                chunk_index=x_pkm_chunk_index,
                started_at=started_at,
            ),
        )


@router.post("/agent-lab/structure", response_model=PKMAgentLabStructureResponse)
async def preview_pkm_structure(
    request: PKMAgentLabStructureRequest,
    token_data: dict = Depends(hub_content_owner),
):
    """Local developer-lab compatibility route; product callers use memory/proposals."""
    environment = (
        str(os.getenv("ENVIRONMENT") or os.getenv("HUSHH_DEPLOY_ENV") or "").strip().lower()
    )
    if environment not in {"development", "dev", "local", "test"}:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Not found")
    return await _generate_pkm_memory_proposals(request, token_data)


class SlicePriceRequest(BaseModel):
    """Public slice metadata + demo audience band. No ciphertext, no user data."""

    category: Literal[
        "identifiers",
        "quasi_identifiers",
        "demographics_lifestyle",
        "private_financial",
    ] = "demographics_lifestyle"
    attribute_count: int = Field(default=1, ge=0, le=10000)
    power: Literal["mass", "mid", "affluent", "hnw", "uhnw"] = "mass"
    mood: Literal["passive", "affinity", "in_market", "hot"] = "passive"
    weeks_stale: int = Field(default=0, ge=0, le=520)
    exclusivity: Literal["shared", "limited", "exclusive"] = "shared"
    geography: Literal["us", "non_us"] = "us"


class SlicePriceResponse(BaseModel):
    suggested_price_cents: int
    currency: str
    floor_cents: int
    breakdown: dict


@router.post("/slice-price", response_model=SlicePriceResponse)
async def compute_slice_price(
    request: SlicePriceRequest,
    _auth: dict = Depends(require_pkm_metadata_access),
):
    """
    Suggested 30-day price for an owner-published public-profile summary.

    Display-only (Phase 1): stateless, reads no ciphertext, persists nothing, and
    does not change any consent scope. The owner sets the real price in a later
    phase; this endpoint keeps the number server-authoritative so the browser
    cannot fabricate it. See docs/architecture/modules/sharing.md.
    """
    breakdown = compute_suggested_price(
        SlicePricingInput(
            category=request.category,
            attribute_count=request.attribute_count,
            power=request.power,
            mood=request.mood,
            weeks_stale=request.weeks_stale,
            exclusivity=request.exclusivity,
            geography=request.geography,
        )
    )
    return SlicePriceResponse(
        suggested_price_cents=breakdown.suggested_price_cents,
        currency=breakdown.currency,
        floor_cents=breakdown.floor_cents,
        breakdown=breakdown.as_dict(),
    )
