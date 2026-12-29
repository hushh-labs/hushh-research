from __future__ import annotations

import asyncio
import logging
from functools import partial, wraps
from time import monotonic
from typing import Any, Literal
from uuid import UUID

import anyio.to_thread
from fastapi import APIRouter, Depends, Header, HTTPException, Path, Query, Request, Response
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field, StrictBool, model_validator, validator

from api.middleware import require_firebase_auth
from api.middlewares.rate_limit import RateLimits, get_rate_limit_key, limiter
from hushh_mcp.services.actor_identity_service import (
    ActorIdentityService,
    ActorIdentitySyncUnavailableError,
)
from hushh_mcp.services.connection_network_service import ConnectionNetworkService
from hushh_mcp.services.connections_service import ConnectionsError, ConnectionsService
from hushh_mcp.services.directory_identity_service import DirectoryIdentityUnavailableError
from hushh_mcp.services.ria_iam_service import (
    IAMSchemaNotReadyError,
    RIAIAMPolicyError,
    RIAIAMService,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/one", tags=["Connections"])


def _service() -> ConnectionsService:
    return ConnectionsService()


def _bounded(function):
    """Include admission, reads, lock waits and downstream work in one response deadline."""

    @wraps(function)
    async def run(*args, **kwargs):
        from hushh_mcp.services.connection_budget import deadline

        token = deadline.set(monotonic() + 7)
        try:
            return await asyncio.wait_for(
                anyio.to_thread.run_sync(
                    partial(function, *args, **kwargs), abandon_on_cancel=True
                ),
                8,
            )
        except TimeoutError:
            raise HTTPException(504, "Check the request and try again.") from None
        finally:
            deadline.reset(token)

    return run


def _admitted(owner: str, chat: str = "", *, write: bool = False) -> ConnectionsService:
    service = _service()
    service.admit_request(owner, chat=chat, write=write)
    return service


def _handle(exc: Exception) -> HTTPException:
    if isinstance(
        exc,
        (ConnectionsError, DirectoryIdentityUnavailableError, ActorIdentitySyncUnavailableError),
    ):
        # Expected, and already carries a code the client can act on.
        return HTTPException(
            status_code=exc.status_code, detail={"code": exc.code, "message": exc.message}
        )
    # Everything else was invisible.
    #
    # Every route on this surface funnels unexpected failures through here and
    # returned a bare 500 with nothing written down, so accepting a connection
    # failed three times in a row and left no trace at all -- the request log
    # showed `500 server_error` and the application log showed nothing. The
    # person sees "That didn't go through. Try again.", retries, and produces
    # another silent 500.
    #
    # The response body stays deliberately opaque: this surface deals in who
    # knows whom, and an exception string can carry user ids or SQL. The
    # traceback goes to the log, where it belongs.
    logger.exception("connections_request_failed error=%s", type(exc).__name__)
    return HTTPException(status_code=500, detail="Connections request failed.")


class CreateRequestBody(BaseModel):
    addressee_user_id: str | None = None
    # A chat profile card names the person by a sealed reference made for this owner and chat.
    person_ref: str | None = Field(None, max_length=1024)
    conversation_id: str | None = Field(None, max_length=256)
    query: str | None = None
    message: str | None = Field(None, max_length=1000)
    requested_scope_handles: list[str] = Field(default_factory=list, max_length=25)
    offered_scope_handles: list[str] = Field(default_factory=list, max_length=25)

    @model_validator(mode="after")
    def one_way_to_name_the_person(self) -> CreateRequestBody:
        if self.person_ref is None and self.conversation_id is None:
            return self
        self.person_ref = (self.person_ref or "").strip()
        self.conversation_id = (self.conversation_id or "").strip()
        if not self.person_ref or not self.conversation_id:
            raise ValueError("A profile card needs both person_ref and conversation_id.")
        if (
            self.addressee_user_id is not None
            or self.query is not None
            or self.message is not None
            or self.requested_scope_handles
            or self.offered_scope_handles
        ):
            raise ValueError("A profile card request takes only person_ref and conversation_id.")
        return self


class AcceptConnectionRequestBody(BaseModel):
    selected_requested_scope_handles: list[str] = Field(default_factory=list, max_length=25)
    selected_offered_scope_handles: list[str] = Field(default_factory=list, max_length=25)


class LinkCircleInviteBody(BaseModel):
    peer_user_id: str


class UpdateVoicePreferencesBody(BaseModel):
    share_scopes_from_last_request: bool


class UpdateNetworkVisibilityBody(BaseModel):
    share_connection_list: StrictBool


class ContactSyncLookup(BaseModel):
    lookup_id: str = Field(..., min_length=8, max_length=64, pattern=r"^[A-Za-z0-9_-]+$")
    hash: str = Field(..., min_length=64, max_length=64, pattern=r"^[a-fA-F0-9]{64}$")
    last4: str = Field(..., min_length=4, max_length=4, pattern=r"^[0-9]{4}$")


class ContactSyncBody(BaseModel):
    lookups: list[ContactSyncLookup] = Field(default_factory=list, max_length=1000)
    # Initial signup recovery must never undo a person's explicit disconnect.
    context: Literal["explicit", "signup"] = "explicit"

    @validator("lookups")
    def unique_lookup_proofs(cls, lookups: list[ContactSyncLookup]) -> list[ContactSyncLookup]:
        lookup_ids = [lookup.lookup_id for lookup in lookups]
        proofs = [(lookup.hash.lower(), lookup.last4) for lookup in lookups]
        if len(lookup_ids) != len(set(lookup_ids)) or len(proofs) != len(set(proofs)):
            raise ValueError("Contact-sync lookup ids and proofs must be unique.")
        return lookups


def _directory_daily_budget_key(request: Request) -> str:
    # Refreshing the visible directory must not consume deliberate search's
    # daily allowance. Both modes remain bounded, with one shared minute cap.
    mode = "search" if request.query_params.get("query", "").strip() else "browse"
    return f"{get_rate_limit_key(request)}:directory:{mode}"


def _directory_daily_limit(key: str) -> str:
    # slowapi passes the bucket key built above, so the budget follows the mode.
    if key.endswith(":directory:browse"):
        return RateLimits.ONE_CONNECT_DIRECTORY_BROWSE_DAILY
    return RateLimits.ONE_CONNECT_DIRECTORY_READ_DAILY


def _fresh_review(
    owner: str, chat: str, query: str, result: dict[str, Any]
) -> dict[str, str] | None:
    """Only a new unambiguous directory read may create another review."""
    from hushh_mcp.services.connect_person_ref import seal_connect_person

    items = result.get("items")
    if not isinstance(items, list) or len(items) != 1 or result.get("hasMore") is not False:
        return None
    person = items[0]
    name = person.get("displayName")
    target = person.get("userId")
    if (
        not name
        or name != query
        or not target
        or target == owner
        or person.get("relationship") != "none"
    ):
        return None
    ref = seal_connect_person(
        owner=owner, chat=chat, target=target, query=query, relationship="none"
    )
    return {"name": name, "relationship": "none", "personRef": ref}


@router.get("/connections/directory")
@limiter.limit(
    _directory_daily_limit,
    key_func=_directory_daily_budget_key,
)
@limiter.limit(RateLimits.ONE_CONNECT_DIRECTORY_READ)
@_bounded
def connections_directory(
    request: Request,
    # Bounded like the information-scope search below it. A name is short; an
    # unbounded query string is just an unbounded LIKE pattern to build.
    query: str = Query(default="", max_length=160),
    page: int = Query(default=1, ge=1),
    limit: int = Query(default=20, ge=1, le=50),
    # Which half of the directory to page through. Defaults to "all", so every
    # caller that predates the advisor split keeps the list it already had.
    audience: str = Query(default="all", pattern="^(all|people|ria)$"),
    name_only: bool = Query(default=False),
    mail_only: bool = Query(default=False),
    # The interactive Find people field uses the typed matching contract.
    typed_search: bool = Query(default=False),
    exclude_connected: bool = Query(default=False),
    firebase_uid: str = Depends(require_firebase_auth),
    chat: str = Query(default="", pattern="^([a-f0-9]{64})?$"),
):
    review = request is not None and request.query_params.get("review") == "1"
    if name_only and mail_only:
        raise HTTPException(status_code=400, detail="Choose one directory search filter.")
    if review and not (
        chat
        and query.strip()
        and name_only
        and page == 1
        and limit == 2
        and audience == "all"
        and not exclude_connected
        and not typed_search
    ):
        raise HTTPException(status_code=400, detail="Start a new review.")
    try:
        kwargs: dict[str, Any] = {"exclude_connected": True} if exclude_connected else {}
        if mail_only:
            kwargs["mail_only"] = True
        if review:
            kwargs["require_unique_identity"] = True
        result = _admitted(firebase_uid, chat, write=False).search_directory(
            firebase_uid,
            query=query,
            page=page,
            limit=limit,
            audience=audience,
            name_only=name_only,
            typed_search=typed_search,
            **kwargs,
        )
        if review:
            from fastapi.responses import JSONResponse

            return JSONResponse(
                {"review": _fresh_review(firebase_uid, chat, query, result)},
                headers={"Cache-Control": "private, no-store"},
            )
        return result
    except Exception as exc:  # noqa: BLE001
        raise _handle(exc) from exc


@router.get("/connections/mutuals")
@limiter.limit(_directory_daily_limit, key_func=_directory_daily_budget_key)
@limiter.limit(RateLimits.ONE_CONNECT_DIRECTORY_READ)
def list_mutual_connections(
    request: Request,
    response: Response,
    person_ref: UUID = Query(...),
    page: int = Query(default=1, ge=1),
    limit: int = Query(default=20, ge=1, le=50),
    firebase_uid: str = Depends(require_firebase_auth),
):
    del request
    response.headers["Cache-Control"] = "private, no-store"
    try:
        return _service().list_mutual_connections_page(
            firebase_uid,
            person_ref=str(person_ref),
            page=page,
            limit=limit,
        )
    except Exception as exc:  # noqa: BLE001
        raise _handle(exc) from exc


@router.get("/connections/network/visibility", deprecated=True)
def network_visibility(response: Response, firebase_uid: str = Depends(require_firebase_auth)):
    response.headers["Cache-Control"] = "private, no-store"
    try:
        with ConnectionNetworkService(_service()) as network:
            return network.preference(firebase_uid)
    except Exception as exc:  # noqa: BLE001
        raise _handle(exc) from exc


@router.patch("/connections/network/visibility", deprecated=True)
def update_network_visibility(
    body: UpdateNetworkVisibilityBody,
    response: Response,
    firebase_uid: str = Depends(require_firebase_auth),
):
    response.headers["Cache-Control"] = "private, no-store"
    try:
        with ConnectionNetworkService(_service()) as network:
            return network.set_preference(firebase_uid, body.share_connection_list)
    except Exception as exc:  # noqa: BLE001
        raise _handle(exc) from exc


@router.get("/connections/network/summary")
@limiter.limit(RateLimits.ONE_CONNECT_DIRECTORY_READ)
def network_summary(
    request: Request,
    response: Response,
    person_ref: UUID = Query(...),
    firebase_uid: str = Depends(require_firebase_auth),
):
    del request
    response.headers["Cache-Control"] = "private, no-store"
    try:
        with ConnectionNetworkService(_service()) as network:
            return network.summary(firebase_uid, str(person_ref))
    except Exception as exc:  # noqa: BLE001
        raise _handle(exc) from exc


@router.get("/connections/network")
@limiter.limit(_directory_daily_limit, key_func=_directory_daily_budget_key)
@limiter.limit(RateLimits.ONE_CONNECT_DIRECTORY_READ)
def browse_network(
    request: Request,
    response: Response,
    person_ref: UUID | None = Query(None),
    degree: int | None = Query(None, ge=1, le=3),
    query: str = Query("", max_length=160),
    page: int = Query(1, ge=1),
    limit: int = Query(20, ge=1, le=50),
    include_suggestions: bool = Query(
        False,
        deprecated=True,
        description="Accepted for older clients. Network results always follow graph distance.",
    ),
    firebase_uid: str = Depends(require_firebase_auth),
):
    del request
    response.headers["Cache-Control"] = "private, no-store"
    try:
        with ConnectionNetworkService(_service()) as network:
            return network.browse(
                firebase_uid,
                person_ref=str(person_ref) if person_ref else None,
                degree=degree,
                query=query,
                page=page,
                limit=limit,
                include_suggestions=include_suggestions,
            )
    except Exception as exc:  # noqa: BLE001
        raise _handle(exc) from exc


@router.get("/connections")
def list_connections(
    response: Response,
    page: int | None = Query(default=None, ge=1),
    limit: int | None = Query(default=None, ge=1, le=100),
    query: str | None = Query(default=None, max_length=160),
    audience: str | None = Query(default=None, pattern="^(all|ria)$"),
    account_check: Literal["observe", "reconcile"] | None = None,
    firebase_uid: str = Depends(require_firebase_auth),
):
    try:
        response.headers["Cache-Control"] = "private, no-store"
        service = _service()
        if all(value is None for value in (page, limit, query, audience)):
            # Compatibility contract: the old no-parameter route remains the
            # complete array until every caller has migrated to pagination.
            return {"items": service.list_connections(firebase_uid)}
        return service.list_connections_page(
            firebase_uid,
            page=page or 1,
            limit=limit or 50,
            query=query or "",
            audience=audience or "all",
            **({"account_check": account_check} if account_check else {}),
        )
    except Exception as exc:  # noqa: BLE001
        raise _handle(exc) from exc


@router.get("/connect/voice-preferences")
def get_connect_voice_preferences(firebase_uid: str = Depends(require_firebase_auth)):
    try:
        return {"preferences": _service().get_voice_preferences(user_id=firebase_uid)}
    except Exception as exc:  # noqa: BLE001
        raise _handle(exc) from exc


@router.patch("/connect/voice-preferences")
def update_connect_voice_preferences(
    body: UpdateVoicePreferencesBody,
    firebase_uid: str = Depends(require_firebase_auth),
):
    try:
        return {
            "preferences": _service().update_voice_preferences(
                user_id=firebase_uid,
                share_scopes_from_last_request=body.share_scopes_from_last_request,
            )
        }
    except Exception as exc:  # noqa: BLE001
        raise _handle(exc) from exc


def _log_contact_sync_result(
    result: dict[str, Any], lookup_count: int, candidate_count: int
) -> None:
    # Metadata-only runtime evidence. Never log a uid, lookup id, digest,
    # trailing digits, contact name, or response item from this boundary.
    logger.info(
        "contact_sync.completed lookup_count=%s candidate_count=%s "
        "matched_count=%s auto_connected_count=%s "
        "already_connected_count=%s request_required_count=%s suppressed_count=%s "
        "indeterminate_count=%s",
        lookup_count,
        candidate_count,
        int(result.get("matchedCount") or 0),
        int(result.get("autoConnectedCount") or 0),
        int(result.get("alreadyConnectedCount") or 0),
        int(result.get("requestRequiredCount") or 0),
        int(result.get("suppressedCount") or 0),
        len(result.get("indeterminateLookupIds") or []),
    )


@router.post("/connections/contact-sync")
@limiter.limit(RateLimits.CONTACT_DISCOVERY_MATCH_DAILY)
@limiter.limit(RateLimits.CONTACT_DISCOVERY_MATCH)
async def sync_contacts(
    request: Request,
    body: ContactSyncBody,
    firebase_uid: str = Depends(require_firebase_auth),
):
    """Match and safely project contact-sourced mutual connections."""
    del request
    lookups = [lookup.dict() for lookup in body.lookups]
    if not lookups:
        return {
            "checkedLookupCount": 0,
            "matchedCount": 0,
            "autoConnectedCount": 0,
            "alreadyConnectedCount": 0,
            "requestRequiredCount": 0,
            "suppressedCount": 0,
            "indeterminateLookupIds": [],
            "items": [],
        }
    service = _service()
    try:
        sync_started_at = await run_in_threadpool(service.begin_contact_sync)
        # Authentication background work runs after the response. Guarantee
        # the requester's verified account evidence is ready in this request too,
        # so a first contact-sync tap cannot fail merely because no earlier
        # authenticated response finished its warmup yet.
        verified_email = await ActorIdentityService().sync_contact_sync_requester_from_firebase(
            firebase_uid
        )
        requester_verification = (
            {"verified_requester_email": verified_email} if verified_email else {}
        )
        # Charge before querying the discovery index. This is intentionally a
        # Postgres authority rather than an in-process limiter so production
        # remains bounded across Cloud Run instances without paid Redis infra.
        await run_in_threadpool(
            service.reserve_contact_sync_lookup_budget,
            firebase_uid,
            len(lookups),
            **requester_verification,
        )
        matches = await RIAIAMService().match_one_network_contact_lookups_exact(
            firebase_uid,
            phone_lookups=lookups,
        )
        result = await run_in_threadpool(
            lambda: service.sync_contact_matches(
                firebase_uid,
                phone_lookups=lookups,
                matches=matches,
                sync_started_at=sync_started_at,
                allow_reconnect=body.context != "signup",
                **requester_verification,
            )
        )
        _log_contact_sync_result(result, len(lookups), len(matches))
        return result
    except IAMSchemaNotReadyError as exc:
        raise HTTPException(
            status_code=503,
            detail={"code": "IAM_SCHEMA_NOT_READY", "message": "Contact sync is unavailable."},
        ) from exc
    except RIAIAMPolicyError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
    except (
        ConnectionsError,
        ActorIdentitySyncUnavailableError,
        DirectoryIdentityUnavailableError,
    ) as exc:
        raise _handle(exc) from None
    except Exception as exc:  # noqa: BLE001 - SQL exceptions can contain submitted phone proofs
        # SQLAlchemy includes bound parameters in exception text/tracebacks.
        # Even a failed proof query must not persist lookup ids, hashes, or
        # phone digits through the generic connections exception logger.
        logger.error("contact_sync.failed error=%s", type(exc).__name__)
        raise HTTPException(status_code=500, detail="Contact sync failed.") from None


@router.get("/connections/{counterpart_user_id}/scope-catalog")
def connection_scope_catalog(
    counterpart_user_id: str = Path(..., min_length=1, max_length=128),
    firebase_uid: str = Depends(require_firebase_auth),
):
    try:
        return _service().get_scope_catalog(firebase_uid, counterpart_user_id)
    except Exception as exc:  # noqa: BLE001
        raise _handle(exc) from exc


@router.get("/connections/{counterpart_user_id}/context")
def connection_person_context(
    response: Response,
    counterpart_user_id: str = Path(..., min_length=1, max_length=128),
    firebase_uid: str = Depends(require_firebase_auth),
):
    response.headers["Cache-Control"] = "private, no-store"
    try:
        return _service().get_person_context(firebase_uid, counterpart_user_id)
    except Exception as exc:  # noqa: BLE001
        raise _handle(exc) from exc


@router.get("/connections/{counterpart_user_id}/information-scopes")
def connection_information_scope_catalog(
    counterpart_user_id: str = Path(..., min_length=1, max_length=128),
    query: str = Query(default="", max_length=160),
    domain: str = Query(default="", max_length=80),
    page: int = Query(default=1, ge=1),
    limit: int = Query(default=20, ge=1, le=100),
    catalog_revision: str = Query(default="", max_length=64),
    firebase_uid: str = Depends(require_firebase_auth),
):
    try:
        return _service().get_information_scope_catalog(
            firebase_uid,
            counterpart_user_id,
            query=query,
            domain=domain,
            page=page,
            limit=limit,
            catalog_revision=catalog_revision,
        )
    except Exception as exc:  # noqa: BLE001
        raise _handle(exc) from exc


@router.get("/connections/requests")
@_bounded
def list_connection_requests(
    offset: int = Query(default=0, ge=0, le=10000),
    direction: str = Query(default="incoming", pattern="^(incoming|outgoing)$"),
    firebase_uid: str = Depends(require_firebase_auth),
    chat: str = Query(default="", pattern="^([a-f0-9]{64})?$"),
):
    try:
        rows = _admitted(firebase_uid, chat, write=False).list_requests(
            firebase_uid, direction=direction, limit=101, offset=offset
        )
        return {"items": rows[:100], "hasMore": len(rows) > 100}
    except Exception as exc:  # noqa: BLE001
        raise _handle(exc) from exc


@router.get("/connections/requests/pending-card")
@_bounded
def resolve_pending_card(
    response: Response,
    person_ref: str = Header(alias="X-Connection-Person-Ref", min_length=1, max_length=1024),
    conversation_id: str = Header(alias="X-Agent-Conversation-Id", min_length=1, max_length=256),
    firebase_uid: str = Depends(require_firebase_auth),
):
    from hushh_mcp.services.connect_person_ref import chat_digest

    response.headers["Cache-Control"] = "private, no-store"
    try:
        return _admitted(firebase_uid, chat_digest(conversation_id)).pending_from_ref(
            firebase_uid, person_ref, conversation_id
        )
    except Exception as exc:
        raise _handle(exc) from exc


@router.post("/connections/requests")
@_bounded
def create_connection_request(
    body: CreateRequestBody,
    firebase_uid: str = Depends(require_firebase_auth),
):
    from hushh_mcp.services.connect_person_ref import chat_digest

    try:
        chat = chat_digest(body.conversation_id) if body.conversation_id else ""
        service = _admitted(firebase_uid, chat, write=True)
        if body.person_ref is not None:
            return {
                "request": service.request_from_ref(
                    firebase_uid,
                    person_ref=body.person_ref,
                    conversation_id=body.conversation_id or "",
                )
            }
        return {
            "request": service.create_request(
                firebase_uid,
                addressee_user_id=body.addressee_user_id,
                query=body.query,
                message=body.message,
                requested_scope_handles=body.requested_scope_handles,
                offered_scope_handles=body.offered_scope_handles,
            )
        }
    except Exception as exc:  # noqa: BLE001
        raise _handle(exc) from exc


@router.get("/connections/requests/{request_id}/scopes")
def connection_scope_proposal_history(
    request_id: str = Path(..., min_length=1, max_length=128),
    firebase_uid: str = Depends(require_firebase_auth),
):
    try:
        return _service().get_scope_proposal_history(firebase_uid, request_id)
    except Exception as exc:  # noqa: BLE001
        raise _handle(exc) from exc


@router.post("/connections/link-circle-invite")
def link_circle_invite(
    body: LinkCircleInviteBody,
    firebase_uid: str = Depends(require_firebase_auth),
):
    try:
        return {
            "result": _service().link_circle_invite(firebase_uid, peer_user_id=body.peer_user_id)
        }
    except Exception as exc:  # noqa: BLE001
        raise _handle(exc) from exc


@router.post("/connections/requests/{request_id}/accept")
@_bounded
def accept_connection_request(
    request_id: str = Path(...),
    body: AcceptConnectionRequestBody | None = None,
    firebase_uid: str = Depends(require_firebase_auth),
    chat: str = Query(default="", pattern="^([a-f0-9]{64})?$"),
):
    try:
        return {
            "result": _admitted(firebase_uid, chat, write=True).accept_request(
                firebase_uid,
                request_id,
                selected_requested_scope_handles=(
                    body.selected_requested_scope_handles if body else None
                ),
                selected_offered_scope_handles=(
                    body.selected_offered_scope_handles if body else None
                ),
            )
        }
    except Exception as exc:  # noqa: BLE001
        raise _handle(exc) from exc


class RejectConnectionRequestBody(BaseModel):
    """Optional. ``block`` also stops the sender from requesting this person again.

    ``report_reason`` reports the request and its message to the Hussh team
    (Google Play user-generated content policy) and always blocks.
    """

    block: bool = False
    report_reason: (
        Literal["spam", "harassment", "inappropriate", "impersonation", "other"] | None
    ) = None


@router.post("/connections/requests/{request_id}/reject")
@_bounded
def reject_connection_request(
    request_id: str = Path(...),
    payload: RejectConnectionRequestBody | None = None,
    firebase_uid: str = Depends(require_firebase_auth),
    chat: str = Query(default="", pattern="^([a-f0-9]{64})?$"),
):
    try:
        return {
            "result": _admitted(firebase_uid, chat, write=True).reject_request(
                firebase_uid,
                request_id,
                block=bool(payload and payload.block),
                report_reason=payload.report_reason if payload else None,
            )
        }
    except Exception as exc:  # noqa: BLE001
        raise _handle(exc) from exc


@router.post("/connections/requests/{request_id}/cancel")
@_bounded
def cancel_connection_request(
    request_id: str = Path(...),
    firebase_uid: str = Depends(require_firebase_auth),
    chat: str = Query(default="", pattern="^([a-f0-9]{64})?$"),
):
    try:
        return {
            "result": _admitted(firebase_uid, chat, write=True).cancel_request(
                firebase_uid, request_id
            )
        }
    except Exception as exc:  # noqa: BLE001
        raise _handle(exc) from exc


@router.delete("/connections/{connection_id}")
def remove_connection(
    connection_id: str = Path(...),
    firebase_uid: str = Depends(require_firebase_auth),
):
    try:
        return {"result": _service().remove_connection(firebase_uid, connection_id)}
    except Exception as exc:  # noqa: BLE001
        raise _handle(exc) from exc
