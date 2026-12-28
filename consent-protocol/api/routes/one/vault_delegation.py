"""Unregistered Dev-only delegation routes. No secret, credential lookup or provider I/O."""

from dataclasses import dataclass
from functools import wraps
from threading import BoundedSemaphore
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, BackgroundTasks, Depends, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.routing import APIRoute
from pydantic import AfterValidator, BaseModel, ConfigDict, Field

from hushh_mcp.services.vault_delegation.actor import TrustedActorVerifier
from hushh_mcp.services.vault_delegation.audit import public_request_payload
from hushh_mcp.services.vault_delegation.authority import DurableDelegationEngine
from hushh_mcp.services.vault_delegation.contracts import (
    DEFAULT_SECONDS,
    MAX_SECONDS,
    MAX_USES,
    DelegationError,
    Lease,
    Purpose,
    Scope,
    delegation_enabled,
)
from hushh_mcp.services.vault_delegation.engine import DelegationEngine
from hushh_mcp.services.vault_delegation.push_notifications import PushSender, RequestNotifications
from hushh_mcp.services.vault_delegation.repository import (
    DelegationRepository,
    SQLRepository,
    StorageUnavailable,
)


def _nonzero(value: UUID) -> UUID:
    if not value.int:
        raise ValueError("Invalid identifier")
    return value


Identifier = Annotated[UUID, AfterValidator(_nonzero)]
Minutes = Annotated[int, Field(strict=True, ge=1, le=MAX_SECONDS // 60)]


class _Body(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class _Scope(_Body):
    owner_id: Identifier
    requester_id: Identifier
    credential_id: Identifier
    connection_id: Identifier
    purpose: Purpose
    origin: str = Field(max_length=261)
    max_uses: int = Field(strict=True, ge=1, le=MAX_USES)

    def domain(self) -> Scope:
        return Scope(**self.model_dump())


class _Request(_Body):
    request_id: Identifier
    scope: _Scope
    duration_minutes: Minutes = DEFAULT_SECONDS // 60


class _Approve(_Body):
    decision: Literal["approve"]
    scope: _Scope
    duration_minutes: Minutes = DEFAULT_SECONDS // 60


class _Decline(_Body):
    decision: Literal["decline"]
    scope: _Scope
    reason: Literal["not_now", "wrong_scope", "unknown_request"] | None = None


class _Use(_Body):
    operation_id: Identifier
    scope: _Scope


# Routes that look something up may use this many of the server's shared worker
# threads (40 by default). The rest stay free, so a stop is never queued behind them.
MAX_BUSY = 16


@dataclass(frozen=True, slots=True, repr=False)
class Intent:
    action: Literal[
        "request", "approve", "decline", "revoke", "revoke_all", "authorize_use", "history"
    ]
    target: UUID | None = None
    scope: Scope | None = None
    minutes: int | None = None
    operation_id: UUID | None = None
    reason: str | None = None


@dataclass(frozen=True, slots=True, repr=False)
class Principal:
    """Trusted adapter result for exactly one Intent. Never parse these facts from JSON."""

    user_id: UUID
    unlocked: bool = False
    confirmed: bool = False
    custody_verified: bool = False


class _PrivateRoute(APIRoute):
    def get_route_handler(self):
        handler = super().get_route_handler()

        async def guarded(request: Request):
            # Default FastAPI validation details include rejected inputs. Never echo them.
            def deny(status: int):
                return JSONResponse(
                    {"detail": "Delegation unavailable"},
                    status_code=status,
                    headers={"Cache-Control": "no-store"},
                )

            # Owners can always stop access, including after the feature is switched off.
            stopping = self.path.endswith(("/revoke", "/emergency-revoke-all"))
            if not stopping and not delegation_enabled():
                return deny(404)
            if request.query_params:
                return deny(422)
            try:
                response = await handler(request)
            except RequestValidationError:
                return deny(422)
            except StorageUnavailable:
                # Not a refusal. An owner must know that a stop still has to be repeated.
                return deny(503)
            except DelegationError:
                return deny(403)
            except Exception:
                # An authority or storage failure may include sensitive diagnostic text.
                return deny(503)
            response.headers["Cache-Control"] = "no-store"
            return response

        return guarded


def get_actor_verifier(request: Request) -> TrustedActorVerifier:
    """Provision this at the composition root. Only tests override this dependency."""
    verifier = getattr(request.app.state, "vault_delegation_verifier", None)
    if type(verifier) is not TrustedActorVerifier:
        raise DelegationError("LEASE_UNVERIFIED")
    return verifier


Verifier = Annotated[TrustedActorVerifier, Depends(get_actor_verifier)]


def create_vault_delegation_router(
    *,
    engine: DelegationEngine,
    repository: DelegationRepository,
    send: PushSender,
) -> APIRouter:
    """Bind metadata and durable authority to one database and transaction."""
    if isinstance(engine, DurableDelegationEngine):
        if engine.repository is not repository:
            raise ValueError("Authority and metadata must share one repository")
    elif isinstance(repository, SQLRepository):
        raise ValueError("SQL metadata requires durable authority")
    router = APIRouter(prefix="/api/one/vault-delegation", route_class=_PrivateRoute)
    notices = RequestNotifications(repository, send)
    busy = BoundedSemaphore(MAX_BUSY)

    def bounded(handler):
        @wraps(handler)
        def limited(*args, **kwargs):
            if not busy.acquire(blocking=False):
                raise RuntimeError("Delegation is busy")
            try:
                return handler(*args, **kwargs)
            finally:
                busy.release()

        return limited

    def actor(authorize: TrustedActorVerifier, request: Request, intent: Intent) -> Principal:
        principal = authorize(request, intent)
        if (
            type(principal) is not Principal
            or type(principal.user_id) is not UUID
            or not principal.user_id.int
        ):
            raise DelegationError("LEASE_UNVERIFIED")
        if (
            intent.action in {"approve", "decline", "revoke", "revoke_all"}
            and principal.confirmed is not True
        ):
            raise DelegationError("APPROVAL_REQUIRED")
        return principal

    @router.post("/requests")
    @bounded
    def submit(verifier: Verifier, request: Request, body: _Request, tasks: BackgroundTasks):
        scope = body.scope.domain()
        who = actor(
            verifier, request, Intent("request", body.request_id, scope, body.duration_minutes)
        )

        def record(lease: Lease) -> None:
            original = Lease(lease.request_id, scope, lease.requested_at, lease.revocation_epoch)
            repository.put(original, body.duration_minutes)

        engine.request(
            requester_id=who.user_id, request_id=body.request_id, scope=scope, record=record
        )
        if repository.pending(body.request_id):
            tasks.add_task(notices.deliver, body.request_id)
        return public_request_payload(body.request_id)

    @router.post("/requests/{request_id}/decision")
    @bounded
    def decide(
        verifier: Verifier, request: Request, request_id: Identifier, body: _Approve | _Decline
    ):
        scope = body.scope.domain()
        minutes = body.duration_minutes if isinstance(body, _Approve) else None
        reason = body.reason if isinstance(body, _Decline) else None
        who = actor(
            verifier, request, Intent(body.decision, request_id, scope, minutes, reason=reason)
        )
        if who.user_id != scope.owner_id:
            raise DelegationError("LEASE_UNVERIFIED")
        reviewed, _ = repository.get(request_id)
        if reviewed.request_id != request_id or reviewed.scope != scope:
            raise DelegationError("SCOPE_MISMATCH")

        # Saved with the grant. A failed write leaves no usable grant behind.
        def record(lease: Lease) -> None:
            repository.decide(request_id, lease, reason)

        if isinstance(body, _Approve):
            lease = engine.approve(
                owner_id=who.user_id,
                reviewed=reviewed,
                unlocked=who.unlocked,
                confirmed=who.confirmed,
                duration=body.duration_minutes * 60,
                record=record,
            )
        else:
            lease = engine.decline(owner_id=who.user_id, reviewed=reviewed, record=record)
        return {
            "request_id": request_id,
            "state": lease.state,
            "lease_id": lease.lease_id,
            "expires_at": lease.expires_at,
        }

    @router.post("/leases/{lease_id}/revoke")
    def revoke(verifier: Verifier, request: Request, lease_id: Identifier, body: _Body):
        who = actor(verifier, request, Intent("revoke", lease_id))
        lease = engine.revoke(owner_id=who.user_id, lease_id=lease_id)
        return {"lease_id": lease_id, "state": lease.state}

    @router.post("/emergency-revoke-all")
    def revoke_all(verifier: Verifier, request: Request, body: _Body):
        who = actor(verifier, request, Intent("revoke_all"))
        epoch = engine.revoke_all(owner_id=who.user_id)
        return {"delegation_revocation_epoch": epoch}

    @router.post("/leases/{lease_id}/authorize-use")
    @bounded
    def authorize_use(verifier: Verifier, request: Request, lease_id: Identifier, body: _Use):
        scope = body.scope.domain()
        who = actor(
            verifier,
            request,
            Intent("authorize_use", lease_id, scope, operation_id=body.operation_id),
        )
        lease = engine.consume(
            requester_id=who.user_id,
            lease_id=lease_id,
            scope=scope,
            custody_verified=who.custody_verified,
            operation_id=body.operation_id,
        )
        return {
            "lease_id": lease_id,
            "operation_id": body.operation_id,
            "used_count": lease.used_count,
            "used_at": lease.used_at,
        }

    @router.get("/history")
    @bounded
    def history(verifier: Verifier, request: Request):
        who = actor(verifier, request, Intent("history"))
        if who.unlocked is not True:
            raise DelegationError("VAULT_LOCKED")
        rows = engine.history(owner_id=who.user_id)
        return {
            "events": [
                {
                    "event": row.event,
                    "owner_id": row.owner_id,
                    "at": row.at,
                    "revocation_epoch": row.revocation_epoch,
                    "request_id": row.request_id,
                    "requester_id": row.requester_id,
                    "credential_id": row.credential_id,
                    "purpose": row.purpose,
                    "expires_at": row.expires_at,
                    "used_at": row.used_at,
                    "used_count": row.used_count,
                }
                for row in rows
            ]
        }

    return router
