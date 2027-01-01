"""Owner-approved paid answers between connected people.

Firebase authorizes the declared financial routes; it grants no information access.
Delivery accepts recipient-bound ciphertext. Separately authorized composition
uses an approved transient projection and decrypts no stored PKM. Signed settlement
and answer fulfillment remain separate from time-limited scope purchases.
"""

from __future__ import annotations

import asyncio
import logging
import time
from typing import Annotated, Any, cast
from uuid import UUID

from fastapi import (
    APIRouter,
    BackgroundTasks,
    Body,
    Depends,
    Header,
    HTTPException,
    Request,
    Response,
)

from api.middleware import require_firebase_auth, require_firebase_auth_read_only
from api.models.hosted_payouts import OnboardBody
from hushh_mcp.services.answer_composer import (
    AnswerComposer,
    AnswerComposerError,
    shared_answer_model,
)
from hushh_mcp.services.answer_composition_contract import PrivateCompositionAssertion
from hushh_mcp.services.answer_composition_receipt import issue_composition_receipt
from hushh_mcp.services.answer_projection_contract import (
    valid_answer_projection,
)
from hushh_mcp.services.answer_scope_resolver import AnswerScopeResolver
from hushh_mcp.services.owner_placement_guard import admit_hub_content, hub_content_firebase
from hushh_mcp.services.person_profile_service import (
    PersonProfileNotFoundError,
    PersonProfileService,
)
from hushh_mcp.services.pkm_answer_config import (
    answer_composer_enabled,
    answer_payment_config,
    answer_requests_enabled,
    answer_stripe_mode,
)
from hushh_mcp.services.pkm_answer_payment_service import (
    AnswerPaymentError,
    PkmAnswerPaymentService,
    answer_payments_enabled,
)
from hushh_mcp.services.pkm_answer_request_service import (
    AnswerRequestError,
    PkmAnswerRequestService,
)
from hushh_mcp.services.pkm_packet_order_service import PacketOrderError
from hushh_mcp.services.pkm_payout_service import PkmPayoutService
from hushh_mcp.services.shared_cipher_relay_service import (
    MAX_UNIFIED_CIPHERTEXT_BYTES,
    SharedCipherError,
    SharedCipherRelayService,
    unified_shared_cipher_enabled,
)
from hushh_mcp.services.shared_cipher_relay_service import (
    availability_metadata as shared_cipher_availability,
)
from hushh_mcp.services.stripe_mode import configured_connect_mode

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/one/answer-requests", tags=["One Paid Answers"])

_STATUS = {
    "connection_required": 403,
    "no_self_request": 422,
    "invalid_question": 422,
    "invalid_request_key": 422,
    "retry_conflict": 409,
    "request_already_pending": 409,
    "invalid_period": 422,
    "invalid_price": 422,
    "invalid_envelope": 422,
    "invalid_engagement_mode": 422,
    "invalid_format_preference": 422,
    "invalid_vault_blob": 422,
    "invalid_share_mode": 422,
    "live_file_grants_not_enabled": 503,
    "invalid_shared_object": 422,
    "payload_too_large": 413,
    "shared_quota_exceeded": 429,
    "recipient_limit_exceeded": 429,
    "shared_object_unavailable": 404,
    "shared_object_expired": 410,
    "shared_cipher_unavailable": 503,
    "invalid_amount": 422,
    "invalid_browser_task": 422,
    "self_escrow_forbidden": 422,
    "no_scopes_approved": 422,
    "model_processing_consent_required": 422,
    "scope_not_offered": 422,
    "request_unavailable": 404,
    "answer_unavailable": 404,
    "request_not_approvable": 409,
    "request_not_engageable": 409,
    "request_expired": 409,
    "request_not_negotiable": 409,
    "offer_already_accepted": 409,
    "negotiation_limit_reached": 409,
    "not_your_turn": 409,
    "insufficient_wallet_balance": 402,
    "composer_not_enabled": 503,
    "request_not_declinable": 409,
    "request_not_revocable": 409,
    "request_not_cancellable": 409,
    "request_not_answerable": 409,
    "request_not_resolvable": 409,
    "answer_already_delivered": 409,
    "payment_required": 402,
    "terms_changed": 409,
    "payment_not_ready": 409,
    "answer_not_ready": 409,
    "composition_receipt_required": 409,
    "answer_not_found": 409,
    "payment_already_paid": 409,
    # The requester paid a session we were about to replace; the webhook
    # settles it. Retrying checkout would double-charge.
    "payment_in_flight": 409,
    # Stripe could not confirm the previous session is dead, so we refuse to
    # mint a second payable one. Retryable.
    "checkout_unavailable": 503,
    "payment_invalid_event": 409,
    "payment_invalid_signature": 400,
}

_DETAIL = {
    403: "You need an active connection with this person.",
    402: "This answer has not been paid for.",
    404: "This request is unavailable.",
    409: "This request cannot change state right now.",
    410: "This shared file has expired.",
    413: "File exceeds the maximum encrypted share size (25 MB).",
    422: "Check the request details.",
    429: "Active encrypted share quota or recipient limit reached.",
}


def _http(error: Exception) -> HTTPException:
    code = (
        str(error)
        if isinstance(error, (AnswerRequestError, AnswerPaymentError, SharedCipherError))
        else ""
    )
    status = _STATUS.get(code, 503)
    detail: str | dict[str, str] = _DETAIL.get(status, "Answers are temporarily unavailable.")
    if code == "request_expired":
        detail = {
            "code": "ANSWER_REQUEST_EXPIRED",
            "message": "This request has expired. A new request is needed.",
        }
    if code == "request_already_pending":
        detail = {
            "code": "ANSWER_REQUEST_ALREADY_PENDING",
            "message": "This request is already waiting for a response.",
        }
    return HTTPException(status_code=status, detail=detail, headers={"Cache-Control": "no-store"})


def _shared_relay() -> SharedCipherRelayService:
    return SharedCipherRelayService()


def _requests() -> PkmAnswerRequestService:
    # The real semantic stage. Without it every request would record
    # resolution_mode='skipped' and the owner would hand-pick every scope,
    # which is the honest fallback but not the product.
    return PkmAnswerRequestService(resolver=AnswerScopeResolver())


def _payments() -> PkmAnswerPaymentService:
    return PkmAnswerPaymentService()


def _require_paid_lane_enabled() -> None:
    """Gate for the money and written-answer path only.

    Staged rollout, defaulting closed exactly like the Drive paywall. Named
    for what it actually gates: asking a question and reviewing one are
    admitted by `_require_requests_enabled` instead, so pausing payments no
    longer closes intake.
    """
    if not (answer_payments_enabled() and answer_composer_enabled()):
        raise HTTPException(
            status_code=503,
            detail="Answers are not available yet.",
            headers={"Cache-Control": "no-store"},
        )


def _require_preparation_enabled() -> None:
    """Gate for preparing the answer. Composer only, never payments.

    The owner's device prepares the answer when they approve, before anyone is
    asked to pay: that is what makes "Answer not found" honest and what lets a
    verified payment release the answer with no second owner action. Preparing
    moves no money, so requiring the payment flag for it put the one step that
    decides whether an answer EXISTS behind the one flag that only decides
    whether it can be SOLD -- and a deployment with payments paused could
    never leave "Checking their memory for an answer".

    Checkout keeps `_require_paid_lane_enabled`; this is the same separation
    `_require_requests_enabled` already makes for intake.
    """
    if not answer_composer_enabled():
        raise HTTPException(
            status_code=503,
            detail="Answers are not available yet.",
            headers={"Cache-Control": "no-store"},
        )


def _require_requests_enabled() -> None:
    """Gate for intake and owner review. Independent of payments.

    A question to a connected person, and that person approving scopes and a
    price, move no money. Checkout keeps its own gate, so a deployment can
    take questions with payments still paused.
    """
    if not answer_requests_enabled():
        raise HTTPException(
            status_code=503,
            detail="Requests are not available yet.",
            headers={"Cache-Control": "no-store"},
        )


@router.get("/availability")
async def answer_requests_available(
    response: Response,
    _user_id: str = Depends(require_firebase_auth_read_only),
) -> dict[str, Any]:
    """The two independent gates, reported separately.

    `requests` admits the question form and the owner's review. `payments`
    admits checkout, and additionally requires usable answer credentials:
    offering a Pay control that cannot mint a Checkout session is the same
    dead control in a more expensive place.

    `enabled` is retained with its original paid-lane meaning so an older
    deployed client keeps failing closed rather than reading a missing field
    as permission.
    """
    response.headers["Cache-Control"] = "private, no-store"
    payments = answer_payments_enabled() and answer_composer_enabled()
    if payments:
        try:
            answer_payment_config()
        except ValueError:
            payments = False
    return {
        "enabled": payments,
        "requests": answer_requests_enabled(),
        "payments": payments,
        "payouts": _payout_mode_allowed(),
        **shared_cipher_availability(),
    }


def _payouts() -> PkmPayoutService:
    key, _, _ = answer_payment_config()
    return PkmPayoutService(mode=answer_stripe_mode(), api_key=key, resume_documents=False)


def _payout_mode_allowed() -> bool:
    """A paused answers lane must not open an Express account in another Connect mode.

    Reported by `/availability` as well as enforced here, so the owner's
    review sheet can omit the payout control instead of offering one that
    404s. One predicate, both callers.
    """
    try:
        return bool(answer_payments_enabled() or answer_stripe_mode() == configured_connect_mode())
    except ValueError:
        return False


def _require_payout_mode() -> None:
    if not _payout_mode_allowed():
        raise HTTPException(
            status_code=404,
            detail="Answer payouts are not available.",
            headers={"Cache-Control": "no-store"},
        )


@router.get("/payout-account")
async def answer_payout_account(
    response: Response, user_id: str = Depends(require_firebase_auth_read_only)
) -> dict[str, Any]:
    _require_payout_mode()
    response.headers["Cache-Control"] = "private, no-store"
    try:
        return cast(dict[str, Any], await _payouts().account_status(user_id=user_id))
    except (PacketOrderError, ValueError):
        raise HTTPException(
            status_code=503, detail="Could not verify answer payout setup. Please retry."
        ) from None


@router.post("/payout-account/{action}")
async def answer_payout_link(
    action: str,
    response: Response,
    user_id: str = Depends(require_firebase_auth),
    body: Annotated[OnboardBody | None, Body()] = None,
) -> dict[str, Any]:
    _require_payout_mode()
    response.headers["Cache-Control"] = "private, no-store"
    if action not in {"onboarding", "dashboard"}:
        raise HTTPException(status_code=404, detail="Payout action unavailable.")
    try:
        service = _payouts()
        if action == "onboarding":
            return cast(
                dict[str, Any],
                await service.onboarding_link(
                    user_id=user_id,
                    surface="answers",
                    purpose="verify" if body and body.purpose == "verify" else "onboarding",
                    **({"attempt_id": str(body.attempt_id)} if body and body.attempt_id else {}),
                ),
            )
        return cast(dict[str, Any], await service.management_link(user_id=user_id))
    except (PacketOrderError, ValueError):
        raise HTTPException(
            status_code=503,
            detail="Could not open answer payout setup. Please retry or contact support.",
        ) from None


@router.post("")
async def create_answer_request(
    response: Response,
    body: dict[str, Any] = Body(...),
    requester_user_id: str = Depends(require_firebase_auth),
    *,
    background_tasks: BackgroundTasks,
) -> dict[str, Any]:
    _require_requests_enabled()
    response.headers["Cache-Control"] = "private, no-store"
    person_ref = str(body.get("personRef") or "").strip()
    owner_user_id = str(body.get("ownerUserId") or "").strip()
    if person_ref:
        if owner_user_id:
            raise HTTPException(status_code=422, detail="Choose one person to ask.")
        try:
            public_ref = str(UUID(person_ref))
        except ValueError:
            raise HTTPException(status_code=422, detail="Choose who to ask.") from None
        try:
            async with asyncio.timeout(6):
                owner_user_id, _ = await asyncio.to_thread(
                    PersonProfileService().get_relationship_target,
                    viewer_user_id=requester_user_id,
                    public_person_ref=public_ref,
                )
        except PersonProfileNotFoundError:
            raise _http(AnswerRequestError("request_unavailable")) from None
        except Exception:
            raise HTTPException(
                status_code=503, detail="This person's profile is unavailable."
            ) from None
    if not owner_user_id:
        raise HTTPException(status_code=422, detail="Choose who to ask.")
    retry_options: dict[str, Any] = {}
    if "preventPendingDuplicate" in body:
        if type(body["preventPendingDuplicate"]) is not bool:
            raise HTTPException(status_code=422, detail="Check the request details.")
        if body["preventPendingDuplicate"]:
            retry_options["prevent_pending_duplicate"] = True
    if body.get("clientRequestId") is not None:
        try:
            retry_options["client_request_id"] = str(UUID(str(body["clientRequestId"])))
        except (TypeError, ValueError):
            raise _http(AnswerRequestError("invalid_request_key")) from None
    # The public reference locates the person; the store separately locks and
    # checks the active connection before admitting the question.
    open_ended_options: dict[str, Any] = {}
    if "engagementMode" in body and body["engagementMode"] is not None:
        open_ended_options["engagement_mode"] = str(body["engagementMode"])
    if "formatPreference" in body and body["formatPreference"] is not None:
        open_ended_options["format_preference"] = str(body["formatPreference"])
    if "offeredAmountCents" in body and body["offeredAmountCents"] is not None:
        open_ended_options["offered_amount_cents"] = body["offeredAmountCents"]
    if "remindMonthly" in body and body["remindMonthly"] is not None:
        open_ended_options["remind_monthly"] = bool(body["remindMonthly"])
    try:
        service = _requests()
        result = await service.create(
            requester_user_id=requester_user_id,
            owner_user_id=owner_user_id,
            question=str(body.get("question") or ""),
            period_start=body.get("periodStart"),
            period_end=body.get("periodEnd"),
            **retry_options,
            **open_ended_options,
        )
        # Zero-token arrival invariant: owner_deferred asks wait for Manish's tap
        # on Check with One before burning any resolver LLM tokens.
        if open_ended_options.get("engagement_mode") != "owner_deferred":
            background_tasks.add_task(service.resolve_pending, request_id=result["requestId"])
        return dict(result)
    except Exception as error:
        raise _http(error) from None


@router.post("/{request_id}/engage")
async def engage_answer_request(
    request_id: UUID,
    background_tasks: BackgroundTasks,
    response: Response,
    body: Annotated[dict[str, Any] | None, Body()] = None,
    owner_user_id: str = Depends(require_firebase_auth),
) -> dict[str, Any]:
    """Owner explicitly taps Check with One to start fulfillment from a 0-token arrival."""
    _require_requests_enabled()
    response.headers["Cache-Control"] = "private, no-store"
    payload = body or {}
    try:
        service = _requests()
        raw_institution = payload.get("institutionName")
        raw_steering = payload.get("steeringPrompt")
        engage_kwargs: dict[str, Any] = {
            "request_id": str(request_id),
            "owner_user_id": owner_user_id,
            "requester_name": str(payload.get("requesterName") or "Your connection")[:120],
            "institution_name": (
                str(raw_institution).strip()[:120]
                if isinstance(raw_institution, str) and raw_institution.strip()
                else None
            ),
        }
        if isinstance(raw_steering, str) and raw_steering.strip():
            engage_kwargs["steering_prompt"] = raw_steering.strip()[:1000]
        result = await service.engage_by_owner(**engage_kwargs)
        background_tasks.add_task(service.resolve_pending, request_id=str(request_id))
        return dict(result)
    except Exception as error:
        raise _http(error) from None


@router.post("/shared-objects")
async def upload_shared_cipher_object(
    request: Request,
    response: Response,
    owner_user_id: str = Depends(require_firebase_auth),
    x_cipher_sha256: str = Header(..., alias="X-Cipher-Sha256"),
    x_cipher_plaintext_bytes: int = Header(..., alias="X-Cipher-Plaintext-Bytes"),
    x_cipher_mime_type: str | None = Header(default=None, alias="X-Cipher-Mime-Type"),
    x_cipher_ttl_seconds: int | None = Header(default=None, alias="X-Cipher-Ttl-Seconds"),
) -> dict[str, Any]:
    """Upload opaque client-encrypted binary ciphertext (`<= 25 MB`) for shared relay."""
    _require_requests_enabled()
    response.headers["Cache-Control"] = "private, no-store"
    if not unified_shared_cipher_enabled():
        raise HTTPException(
            status_code=503,
            detail="Shared ciphertext object storage is not enabled.",
            headers={"Cache-Control": "private, no-store"},
        )
    declared = request.headers.get("content-length")
    if declared and declared.isdecimal() and int(declared) > MAX_UNIFIED_CIPHERTEXT_BYTES:
        raise HTTPException(
            status_code=413,
            detail=_DETAIL[413],
            headers={"Cache-Control": "private, no-store"},
        )
    buf = bytearray()
    async for chunk in request.stream():
        if not chunk:
            continue
        if len(buf) + len(chunk) > MAX_UNIFIED_CIPHERTEXT_BYTES:
            raise HTTPException(
                status_code=413,
                detail=_DETAIL[413],
                headers={"Cache-Control": "private, no-store"},
            )
        buf.extend(chunk)
    try:
        return dict(
            await _shared_relay().upload_staging_object(
                owner_user_id=owner_user_id,
                ciphertext=bytes(buf),
                sha256=x_cipher_sha256,
                plaintext_bytes=x_cipher_plaintext_bytes,
                mime_type=x_cipher_mime_type,
                ttl_seconds=x_cipher_ttl_seconds,
            )
        )
    except Exception as error:
        raise _http(error) from None


@router.get("/{request_id}/shared-object")
async def download_shared_cipher_object(
    request_id: UUID,
    requester_user_id: str = Depends(require_firebase_auth_read_only),
) -> Response:
    """Download raw opaque ciphertext bytes for an already-delivered request.

    Deliberately ungated on the rollout write flag so recipients keep access to
    files already delivered to them.
    """
    try:
        result = await _shared_relay().download_ciphertext_for_request(
            requester_user_id=requester_user_id,
            request_id=str(request_id),
        )
    except Exception as error:
        raise _http(error) from None
    return Response(
        content=result["ciphertext"],
        media_type="application/octet-stream",
        headers={
            "Cache-Control": "private, no-store",
            "Pragma": "no-cache",
            "Content-Disposition": "attachment",
            "X-Content-Type-Options": "nosniff",
            "X-Cipher-Object-Id": result["objectId"],
            "X-Cipher-Sha256": result["sha256"],
            "X-Cipher-Plaintext-Bytes": str(result["plaintextBytes"]),
        },
    )


@router.post("/{request_id}/vault-blob-release")
async def release_vault_blob_for_answer_request(
    request_id: UUID,
    response: Response,
    body: dict[str, Any] = Body(...),
    owner_user_id: str = Depends(require_firebase_auth),
) -> dict[str, Any]:
    """Bind an encrypted artifact or unified reply for $0 free or priced release."""
    _require_requests_enabled()
    raw_price = body.get("releasePriceCents", 0)
    if (
        not isinstance(raw_price, bool)
        and isinstance(raw_price, (int, float))
        and raw_price > 0
        and not answer_payments_enabled()
    ):
        raise HTTPException(
            status_code=503,
            detail="Paid answers are coming soon.",
            headers={"Cache-Control": "no-store"},
        )
    response.headers["Cache-Control"] = "private, no-store"
    try:
        release_kwargs: dict[str, Any] = {
            "owner_user_id": owner_user_id,
            "request_id": str(request_id),
            "vault_blob_ref": body.get("vaultBlobRef") or {},
            "release_price_cents": body.get("releasePriceCents", 0),
            "remind_monthly": bool(body.get("remindMonthly")),
            "envelope": body.get("envelope"),
        }
        if body.get("sourceKind") is not None:
            release_kwargs["source_kind"] = str(body["sourceKind"])
        if body.get("linkedBrowserTaskId") is not None:
            release_kwargs["linked_browser_task_id"] = str(body["linkedBrowserTaskId"])
        if body.get("sharedObjectId") is not None:
            release_kwargs["shared_object_id"] = str(body["sharedObjectId"])
        if body.get("shareMode") is not None:
            release_kwargs["share_mode"] = str(body["shareMode"])
        if body.get("sourceFileId") is not None:
            release_kwargs["source_file_id"] = str(body["sourceFileId"])
        return dict(await _requests().stage_vault_blob_release(**release_kwargs))
    except Exception as error:
        raise _http(error) from None


@router.post("/{request_id}/counter-offer")
async def counter_offer_answer_request(
    request_id: UUID,
    response: Response,
    body: dict[str, Any] = Body(...),
    actor_user_id: str = Depends(require_firebase_auth),
) -> dict[str, Any]:
    """Propose a multi-round hussh Coin counter-offer (0 or $1..$500 whole dollars)."""
    _require_requests_enabled()
    raw_amount = body.get("amountCents")
    if (
        not isinstance(raw_amount, bool)
        and isinstance(raw_amount, (int, float))
        and raw_amount > 0
        and not answer_payments_enabled()
    ):
        raise HTTPException(
            status_code=503,
            detail="Paid answers are coming soon.",
            headers={"Cache-Control": "no-store"},
        )
    response.headers["Cache-Control"] = "private, no-store"
    try:
        return dict(
            await _requests().counter_offer(
                actor_user_id=actor_user_id,
                request_id=str(request_id),
                amount_cents=body.get("amountCents"),
                note=body.get("note"),
            )
        )
    except Exception as error:
        raise _http(error) from None


@router.post("/{request_id}/accept-offer")
async def accept_offer_answer_request(
    request_id: UUID,
    response: Response,
    actor_user_id: str = Depends(require_firebase_auth),
) -> dict[str, Any]:
    """Accept the counterpart's latest proposed hussh Coin offer."""
    _require_requests_enabled()
    response.headers["Cache-Control"] = "private, no-store"
    try:
        return dict(
            await _requests().accept_offer(
                actor_user_id=actor_user_id,
                request_id=str(request_id),
            )
        )
    except Exception as error:
        raise _http(error) from None


@router.get("/{request_id}/escrow/quote")
async def quote_answer_request_escrow(
    request_id: UUID,
    response: Response,
    requester_user_id: str = Depends(require_firebase_auth_read_only),
) -> dict[str, Any]:
    """Return hybrid hussh Coin wallet balance split versus Stripe shortfall."""
    _require_requests_enabled()
    response.headers["Cache-Control"] = "private, no-store"
    try:
        return dict(
            await _requests().quote_escrow(
                requester_user_id=requester_user_id,
                request_id=str(request_id),
            )
        )
    except Exception as error:
        raise _http(error) from None


@router.post("/{request_id}/escrow/pay")
async def pay_answer_request_with_escrow(
    request_id: UUID,
    response: Response,
    requester_user_id: str = Depends(require_firebase_auth),
) -> dict[str, Any]:
    """Settle an approved staged reply directly with hussh Coin wallet escrow."""
    if not answer_payments_enabled():
        raise HTTPException(
            status_code=503,
            detail="Answers are not available yet.",
            headers={"Cache-Control": "no-store"},
        )
    response.headers["Cache-Control"] = "private, no-store"
    try:
        return dict(
            await _requests().pay_with_escrow(
                requester_user_id=requester_user_id,
                request_id=str(request_id),
            )
        )
    except Exception as error:
        raise _http(error) from None


@router.post("/{request_id}/not-found")
async def mark_answer_request_not_found(
    request_id: UUID,
    response: Response,
    body: Annotated[dict[str, Any] | None, Body()] = None,
    owner_user_id: str = Depends(require_firebase_auth),
) -> dict[str, Any]:
    """Close a request honestly as not_found with zero charge and escrow refund."""
    response.headers["Cache-Control"] = "private, no-store"
    payload = body or {}
    try:
        return dict(
            await _requests().mark_not_found(
                owner_user_id=owner_user_id,
                request_id=str(request_id),
                reason=payload.get("reason"),
            )
        )
    except Exception as error:
        raise _http(error) from None


@router.post("/{request_id}/link-browser-task")
async def link_browser_task_to_answer_request(
    request_id: UUID,
    response: Response,
    body: dict[str, Any] = Body(...),
    owner_user_id: str = Depends(require_firebase_auth),
) -> dict[str, Any]:
    """Associate a Sandbox Browser task with a pending open-ended request."""
    _require_requests_enabled()
    response.headers["Cache-Control"] = "private, no-store"
    try:
        return dict(
            await _requests().link_browser_task(
                owner_user_id=owner_user_id,
                request_id=str(request_id),
                browser_task_id=str(body.get("browserTaskId") or ""),
            )
        )
    except Exception as error:
        raise _http(error) from None


@router.post("/{request_id}/resolve")
async def retry_answer_resolution(
    request_id: UUID,
    background_tasks: BackgroundTasks,
    response: Response,
    owner_user_id: str = Depends(require_firebase_auth),
) -> dict[str, bool]:
    _require_requests_enabled()
    response.headers["Cache-Control"] = "private, no-store"
    try:
        service = _requests()
        await service.retry_resolution(request_id=str(request_id), owner_user_id=owner_user_id)
        background_tasks.add_task(service.resolve_pending, request_id=str(request_id))
        return {"accepted": True}
    except Exception as error:
        raise _http(error) from None


@router.get("/runtime")
async def answer_processing_runtime(
    response: Response, user_id: str = Depends(require_firebase_auth_read_only)
) -> dict[str, Any]:
    _require_preparation_enabled()
    await admit_hub_content(user_id, "answer_runtime_metadata")
    response.headers["Cache-Control"] = "private, no-store"
    runtime, _ = shared_answer_model()
    return {"processingRuntime": runtime}


@router.get("/inbox")
async def owner_inbox(
    response: Response,
    include_settled: bool = False,
    settled_limit: int = 25,
    owner_user_id: str = Depends(require_firebase_auth_read_only),
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "private, no-store"
    bounded_limit = max(1, min(int(settled_limit), 50))
    try:
        return {
            "requests": await _requests().pending_for_owner(
                owner_user_id=owner_user_id,
                include_settled=bool(include_settled),
                settled_limit=bounded_limit,
            )
        }
    except Exception as error:
        raise _http(error) from None


@router.get("/{request_id}/state")
async def participant_state(
    request_id: UUID, response: Response, user_id: str = Depends(require_firebase_auth_read_only)
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "private, no-store"
    try:
        return dict(
            await _requests().participant_state(user_id=user_id, request_id=str(request_id))
        )
    except Exception as error:
        raise _http(error) from None


@router.post("/{request_id}/approve")
async def approve_answer_request(
    request_id: UUID,
    response: Response,
    body: dict[str, Any] = Body(...),
    owner_user_id: str = Depends(require_firebase_auth),
) -> dict[str, Any]:
    _require_requests_enabled()
    response.headers["Cache-Control"] = "private, no-store"
    scopes = body.get("scopes")
    if not isinstance(scopes, list):
        raise HTTPException(status_code=422, detail="Choose the information to share.")
    try:
        return dict(
            await _requests().approve(
                owner_user_id=owner_user_id,
                request_id=str(request_id),
                scopes=[str(scope) for scope in scopes],
                amount_cents=body.get("amountCents"),
                model_processing_consent=body.get("modelProcessingConsent") is True,
                **(
                    {"processing_runtime": body["processingRuntime"]}
                    if "processingRuntime" in body
                    else {}
                ),
            )
        )
    except Exception as error:
        raise _http(error) from None


@router.post("/{request_id}/decline")
async def decline_answer_request(
    request_id: UUID,
    response: Response,
    owner_user_id: str = Depends(require_firebase_auth),
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "private, no-store"
    try:
        return dict(
            await _requests().decline(owner_user_id=owner_user_id, request_id=str(request_id))
        )
    except Exception as error:
        raise _http(error) from None


@router.post("/{request_id}/revoke")
async def revoke_answer_request(
    request_id: UUID,
    response: Response,
    body: dict[str, Any] | None = Body(default=None),
    owner_user_id: str = Depends(require_firebase_auth),
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "private, no-store"
    reason = body.get("reason") if isinstance(body, dict) else None
    try:
        return dict(
            await _requests().revoke_and_dispose(
                owner_user_id=owner_user_id,
                request_id=str(request_id),
                reason=str(reason) if isinstance(reason, str) else None,
            )
        )
    except Exception as error:
        raise _http(error) from None


@router.post("/{request_id}/cancel")
async def cancel_answer_request(
    request_id: UUID,
    response: Response,
    requester_user_id: str = Depends(require_firebase_auth),
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "private, no-store"
    try:
        return dict(
            await _requests().cancel(
                requester_user_id=requester_user_id, request_id=str(request_id)
            )
        )
    except Exception as error:
        raise _http(error) from None


@router.get("/{request_id}/payment")
async def get_answer_payment(
    request_id: UUID,
    response: Response,
    requester_user_id: str = Depends(require_firebase_auth_read_only),
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "private, no-store"
    try:
        return dict(
            await _payments().get_payment(
                requester_user_id=requester_user_id, request_id=str(request_id)
            )
        )
    except Exception as error:
        raise _http(error) from None


@router.post("/{request_id}/payment/checkout")
async def create_answer_checkout(
    request_id: UUID,
    response: Response,
    requester_user_id: str = Depends(require_firebase_auth),
) -> dict[str, Any]:
    if not answer_payments_enabled():
        raise HTTPException(
            status_code=503,
            detail="Answers are not available yet.",
            headers={"Cache-Control": "no-store"},
        )
    payments = _payments()
    if not answer_composer_enabled():
        stage_check = getattr(type(payments), "has_vault_artifact_stage", None)
        explicit_check = getattr(payments, "__dict__", {}).get("has_vault_artifact_stage")
        is_artifact = False
        if callable(explicit_check):
            is_artifact = bool(
                await explicit_check(
                    requester_user_id=requester_user_id, request_id=str(request_id)
                )
            )
        elif callable(stage_check):
            is_artifact = bool(
                await payments.has_vault_artifact_stage(
                    requester_user_id=requester_user_id, request_id=str(request_id)
                )
            )
        if not is_artifact:
            raise HTTPException(
                status_code=503,
                detail="Answers are not available yet.",
                headers={"Cache-Control": "no-store"},
            )
    response.headers["Cache-Control"] = "private, no-store"
    try:
        return dict(
            await payments.checkout(requester_user_id=requester_user_id, request_id=str(request_id))
        )
    except Exception as error:
        raise _http(error) from None


@router.get("/answerable")
async def answerable_for_owner(
    response: Response,
    owner_user_id: str = Depends(require_firebase_auth_read_only),
) -> dict[str, Any]:
    """Unprepared work for the owner's device sweep.

    Approved-and-unprepared as well as paid-and-undelivered: the answer is
    normally prepared at approval, before anyone is asked to pay for it.

    Returns questions and approved scope handles only; the device reads values
    from its own decrypted PKM.
    """
    _require_preparation_enabled()
    response.headers["Cache-Control"] = "private, no-store"
    try:
        return {"requests": await _requests().claim_answerable(owner_user_id=owner_user_id)}
    except Exception as error:
        raise _http(error) from None


@router.post("/{request_id}/compose")
async def compose_answer(
    request_id: UUID,
    response: Response,
    body: dict[str, Any] = Body(...),
    owner_user_id: str = Depends(hub_content_firebase),
) -> dict[str, Any]:
    """Prepare an owner-approved answer or recover a historical paid answer.

    Current owner placement, exact scope and model-processing consent gate
    provider work. The device supplies its selected projection and seals the
    returned answer; this endpoint persists nothing and decrypts nothing.
    """
    _require_preparation_enabled()
    response.headers["Cache-Control"] = "private, no-store"
    if not answer_composer_enabled():
        raise HTTPException(
            status_code=503,
            detail="Answer writing is not enabled.",
            headers={"Cache-Control": "no-store"},
        )
    projection = body.get("projection")
    if not isinstance(projection, dict) or not projection:
        raise HTTPException(status_code=422, detail="Check the request details.")
    try:
        work = await _requests().assert_answerable(
            owner_user_id=owner_user_id, request_id=str(request_id)
        )
    except Exception as error:
        raise _http(error) from None
    if work.get("modelProcessingConsented") is not True:
        raise HTTPException(status_code=409, detail="Owner model-processing consent is required.")
    if not valid_answer_projection(work, projection):
        raise HTTPException(status_code=422, detail="Check the approved information.")
    runtime, model = shared_answer_model()
    approved_runtime = work.get("processingRuntime")
    if (approved_runtime is not None and approved_runtime != runtime) or (
        approved_runtime is None and runtime["provider"] != "gemini"
    ):
        raise HTTPException(409, detail={"code": "ANSWER_PROCESSOR_APPROVAL_REQUIRED"})
    started = time.monotonic()
    try:
        await admit_hub_content(owner_user_id, "paid_answer_writer")
        written = await AnswerComposer(model=model).compose(
            question=work["question"],
            projection=projection,
            period=work.get("period"),
            omitted_scopes=work.get("omittedScopes") or (),
            user_id=owner_user_id,
        )
    except AnswerComposerError:
        # A model failure remains queued on the device for retry; the deadline
        # worker refunds it if a written answer cannot be delivered.
        return {"answerMode": "projection", "answer": None}
    finally:
        logger.info(
            "answer.lifecycle request=%s stage=gemini_compose duration_ms=%.2f",
            request_id,
            (time.monotonic() - started) * 1000,
        )
    if written["gaps"]:
        # Gemini reports incomplete coverage. There is no payable answer or
        # receipt; preparation remains available for an explicit retry.
        return {"answerMode": "projection", "answer": None, "gaps": written["gaps"]}
    await admit_hub_content(owner_user_id, "paid_answer_receipt")
    if shared_answer_model()[0] != runtime:
        raise HTTPException(409, detail={"code": "ANSWER_PROCESSOR_CHANGED"})
    receipt = issue_composition_receipt(
        request_id=str(request_id),
        owner_user_id=owner_user_id,
        terms_digest=work["termsDigest"],
        processing_runtime=approved_runtime,
        answer=written["answer"],
        projection=projection,
        period=work.get("period"),
    )
    return {"answerMode": "agent", **written, "compositionReceipt": receipt}


@router.post("/{request_id}/deliver")
async def deliver_answer(
    request_id: UUID,
    response: Response,
    body: dict[str, Any] = Body(...),
    owner_user_id: str = Depends(require_firebase_auth),
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "private, no-store"
    envelope = body.get("envelope")
    if not isinstance(envelope, dict):
        raise HTTPException(status_code=422, detail="Check the request details.")
    source_revisions = body.get("sourceRevisions")
    try:
        return dict(
            await _requests().deliver(
                owner_user_id=owner_user_id,
                request_id=str(request_id),
                envelope=envelope,
                source_revisions=source_revisions if isinstance(source_revisions, dict) else None,
                has_content=bool(body.get("hasContent", True)),
                composition_receipt=body.get("compositionReceipt"),
            )
        )
    except Exception as error:
        raise _http(error) from None


@router.get("/{request_id}/answer")
async def get_answer(
    request_id: UUID,
    response: Response,
    requester_user_id: str = Depends(require_firebase_auth_read_only),
) -> dict[str, Any]:
    """Ciphertext to its requester only. Deliberately ungated.

    Reading an answer already delivered is not a purchase. The rollout gate
    used to sit here, which meant pausing payments made an answer the
    requester had already paid for unreadable -- the same regression
    `test_cancel_remains_available_after_admission_paused` guards on the
    other side. Entitlement is enforced where it belongs and does not depend
    on a flag: a delivery row exists only because `/deliver` verified a paid
    order, and the read joins on `requester_user_id`.
    """
    response.headers["Cache-Control"] = "private, no-store"
    try:
        return dict(
            await _requests().fetch_answer(
                requester_user_id=requester_user_id, request_id=str(request_id)
            )
        )
    except Exception as error:
        raise _http(error) from None


@router.post("/{request_id}/pod-composition-receipt")
async def private_composition_receipt(
    request_id: UUID,
    request: Request,
    response: Response,
    body: PrivateCompositionAssertion,
    authorization: str | None = Header(default=None),
) -> dict[str, str]:
    """Current-primary assertion only. No PKM, answer or signing key crosses this door."""
    from api.routes.one.pod_identity_auth import verify_pod_request
    from api.routes.one.pod_owner_feed import _resolve_owner
    from api.utils.firebase_auth import _assert_account_not_deleted
    from hushh_mcp.services.answer_composition_contract import private_answer_binding
    from hushh_mcp.services.answer_composition_receipt import (
        CompositionReceiptError,
        issue_private_composition_receipt,
        verify_private_authority,
    )
    from hushh_mcp.services.personal_agent_registry_repo import PersonalAgentRegistryRepo

    _require_preparation_enabled()
    if not answer_composer_enabled():
        raise HTTPException(503, detail="Answer writing is not enabled.")
    response.headers["Cache-Control"] = "private, no-store"
    verified = await verify_pod_request(request, authorization, owner_bound=True)
    if verified is None or not verified.signed or verified.standby:
        raise HTTPException(401, detail="Signed primary agent required.")
    registry = PersonalAgentRegistryRepo()
    original = await _resolve_owner(verified, registry)
    owner = original[0]
    await asyncio.to_thread(_assert_account_not_deleted, owner)
    try:
        work = await _requests().assert_answerable(owner_user_id=owner, request_id=str(request_id))
        if (
            work.get("modelProcessingConsented") is not True
            or work.get("processingRuntime") != body.processingRuntime.model_dump()
            or body.processingRuntime.mode != "private"
        ):
            raise PermissionError
        binding = private_answer_binding(await registry.get(owner))
        verify_private_authority(body.authorityToken, work=work, binding=binding)
        if await _resolve_owner(verified, registry) != original:
            raise PermissionError
        await asyncio.to_thread(_assert_account_not_deleted, owner)
        receipt = issue_private_composition_receipt(
            work=work,
            binding=binding,
            processing_runtime=body.processingRuntime.model_dump(),
            selection_revision=body.selectionRevision,
            runtime_mode=body.runtimeMode,
            answer_digest=body.answerDigest,
            input_digest=body.inputDigest,
        )
    except (CompositionReceiptError, ValueError, PermissionError, AnswerRequestError):
        raise HTTPException(409, detail="Private answer authority changed.") from None
    return {"compositionReceipt": receipt}
