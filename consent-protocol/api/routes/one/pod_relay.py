"""The hub's owner doors to a pod, and the turns they must never carry.

Content reaches the hub only for a Shared owner (no pod): ``/turn`` and conversation
close admit through ``hub_content_firebase``, so every private placement gets 409 before
a grant or a dial (``_refuse_own_cloud`` is a row backstop). Own-cloud AND Hussh Pods
chat is direct only, never through the hub; the hub issues body-less chat-grants.

Every door applies three fail-closed guards, in order: an authenticated owner
(``require_firebase_auth``); ownership of THIS HusshID, audited either way on the
POD_ACCESS ledger (``PodAccessAuditService.authorize_owner_read``); and the hub calling
the pod as itself (``run.invoker``), so no shared secret crosses the boundary.
The address comes only from the row the hub wrote; missing hub identity refuses before
network access; redirects are a safe 502, so a pod response does not forward the
owner's projection, model credential or consent grant elsewhere.
404 while ``PERSONAL_AGENT_ENABLED`` is off, like every personal-agent surface.
"""

from __future__ import annotations

import asyncio
import logging
import os
from collections.abc import Mapping
from typing import Any, Literal, Optional

from fastapi import APIRouter, Body, Depends, HTTPException, Path, Query, Request
from pydantic import BaseModel, ConfigDict, Field
from starlette.concurrency import run_in_threadpool

from api.middleware import require_firebase_auth
from api.routes.one.pod_memory_provider_grant import (
    _issue_memory_provider_grant,
)
from api.routes.one.pod_memory_provider_grant import (
    router as memory_provider_grant_router,
)
from hushh_mcp.constants import ConsentScope
from hushh_mcp.runtime_settings import personal_agent_enabled, pod_data_door_enabled
from hushh_mcp.services.compute_backend import is_owner_cloud_target
from hushh_mcp.services.owner_placement_guard import hub_content_firebase
from hushh_mcp.services.personal_agent_grant_service import PersonalAgentDisabledError
from hushh_mcp.services.personal_agent_registry_repo import PersonalAgentRegistryRepo
from hushh_mcp.services.pod_access_audit import (
    PERSONAL_AGENT_ID,
    PodAccessAuditService,
    PodAccessDenied,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/one/u", tags=["personal-agent"])
router.include_router(memory_provider_grant_router)

_INFO_TIMEOUT_SECONDS = 5.0
# Allow uncached identity acquisition (10s), provider probing (20s) and margin.
_MODEL_DIAGNOSTIC_TIMEOUT_SECONDS = 35.0
# Model turns exceed status-read latency. Keep the relay above the pod's 155s
# route bound so its typed 504 arrives first; test_timeout_ladder pins this order.
_TURN_TIMEOUT_SECONDS = 160.0
# The names are the single wire contract shared by text and Live pod relays.
# Each value is a short-lived, owner-scoped consent grant; no caller may add a
# header outside this allowlist.
POD_DATA_DOOR_NAMES: tuple[str, ...] = (
    "invoke",
    "marketplace",
    "nav",
    "location",
    "email",
    "calendar",
)


def _require_enabled() -> None:
    if not personal_agent_enabled():
        raise HTTPException(status_code=404, detail="personal agent is not available")


def _refuse_own_cloud(row: dict) -> None:
    """Backstop behind the route guard: own-cloud content never reaches the hub."""
    if is_owner_cloud_target(row.get("deployment_target")):
        raise HTTPException(409, detail={"code": "AGENT_PRIVATE_RUNTIME_REQUIRED"})


def _canonical_pod_url(row: dict) -> Optional[str]:
    """The canonical HTTPS pod URL recorded in registry metadata."""
    metadata = row.get("backend_metadata")
    if not isinstance(metadata, dict):
        return None
    url = str(metadata.get("url") or "").strip().rstrip("/")
    if not url.startswith("https://"):
        return None
    return url


def _pod_url(row: dict) -> Optional[str]:
    """The pod's URL as the HUB recorded it, mapped to local sandbox edge when configured."""
    url = _canonical_pod_url(row)
    if not url:
        return None
    env = os.environ.get("ENVIRONMENT", "").strip().lower()
    local_edge = os.environ.get("HUSSH_LOCAL_SANDBOX_EDGE_URL", "").strip().rstrip("/")
    if env in {"local", "development"} and local_edge:
        from urllib.parse import urlsplit

        parsed_local = urlsplit(local_edge)
        parsed_url = urlsplit(url)
        if parsed_local.hostname in {"127.0.0.1", "localhost"} and parsed_url.path.startswith(
            "/u/"
        ):
            return f"{parsed_local.scheme}://{parsed_local.netloc}{parsed_url.path}"
    return url


def _identity_token(audience: str) -> Optional[str]:
    if audience.startswith(("http://127.0.0.1", "http://localhost")) or (
        os.environ.get("ENVIRONMENT", "").strip().lower() in {"local", "development"}
        and not os.environ.get("K_SERVICE")
    ):
        return None
    try:
        import google.auth.transport.requests
        import google.oauth2.id_token

        request = google.auth.transport.requests.Request()
        token = google.oauth2.id_token.fetch_id_token(request, audience)
        return str(token) if token else None
    except Exception as exc:  # noqa: BLE001 - unauthenticated call is simply refused
        logger.info("pod_relay.identity_token_failed %s", type(exc).__name__)
        return None


async def _proxy_get(
    url: str, path: str, *, session: Any = None, timeout: float = _INFO_TIMEOUT_SECONDS
) -> tuple[int, Any]:
    client: Any = session
    if client is None:
        import requests  # type: ignore[import-untyped]  # noqa: PLC0415 - deferred so tests can inject

        client = requests
    is_local_dev_loopback = os.environ.get("ENVIRONMENT", "").strip().lower() in {
        "local",
        "development",
    } and (url.startswith("http://127.0.0.1:") or url.startswith("http://localhost:"))
    token = None if is_local_dev_loopback else await run_in_threadpool(_identity_token, url)
    if not token and not is_local_dev_loopback:
        return 503, {"detail": "pod identity unavailable"}
    headers = {"Authorization": f"Bearer {token}"} if token else {}
    try:
        response = await run_in_threadpool(
            lambda: client.get(
                f"{url}{path}",
                headers=headers,
                timeout=timeout,
                allow_redirects=False,
            )
        )
    except Exception as exc:  # noqa: BLE001 - a pod that is not up is a 503, not a 500
        logger.info("pod_relay.unreachable %s", type(exc).__name__)
        return 503, {"detail": "pod unreachable"}
    if 300 <= getattr(response, "status_code", 502) < 400:
        return 502, {"detail": "pod redirect refused"}
    try:
        body = response.json()
    except Exception:  # noqa: BLE001
        body = {"detail": "pod returned a non-JSON body"}
    return getattr(response, "status_code", 502), body


def _correlation_headers(request: Any) -> dict[str, str]:
    """The request/trace ids this turn arrived with, to carry into the pod.

    The browser mints a request id and the hub honours it -- and the chain stopped
    dead at this boundary. The pod's middleware then minted an unrelated UUID, so
    nothing linked a hub request to the pod request it caused, and "my agent gave a
    bad answer" could not be traced past the relay.

    The pod's middleware already accepts these exact header names and prefers an
    inbound value over a fresh one, so forwarding is the entire fix.

    Carries only opaque correlation ids -- never identity, never holdings. Tolerates
    any request-like object, because a correlation id must never be the reason a turn
    fails.
    """
    headers = getattr(request, "headers", None) or {}
    out: dict[str, str] = {}
    for name in ("x-request-id", "x-trace-id"):
        value = ""
        try:
            value = str(headers.get(name) or "").strip()
        except Exception:  # noqa: BLE001 - see above
            value = ""
        if value:
            out[name] = value[:128]
    return out


async def _proxy_post(
    url: str,
    path: str,
    *,
    body: dict,
    consent_token: str,
    correlation: dict[str, str] | None = None,
    session: Any = None,
) -> tuple[int, Any]:
    """POST to a pod as the hub, carrying the owner's standing read grant.

    Longer timeout than the info proxy: this waits on a model, not a status read.
    A person's question routinely takes tens of seconds to answer, and a 5s bound
    would turn every real turn into a spurious "your agent is not answering".
    """
    client: Any = session
    if client is None:
        import requests  # type: ignore[import-untyped]  # noqa: PLC0415 - deferred so tests can inject

        client = requests
    token = await run_in_threadpool(_identity_token, url)
    if not token:
        return 503, {"detail": "pod identity unavailable"}
    headers = {"Content-Type": "application/json", "Authorization": f"Bearer {token}"}
    if consent_token:
        headers["X-Consent-Token"] = consent_token
    headers.update(correlation or {})
    try:
        response = await run_in_threadpool(
            lambda: client.post(
                f"{url}{path}",
                json=body,
                headers=headers,
                timeout=_TURN_TIMEOUT_SECONDS,
                # A 307/308 could forward the owner's projection, model key and
                # consent grant to a destination outside the registered pod.
                allow_redirects=False,
            )
        )
    except Exception as exc:  # noqa: BLE001 - a pod that is not up is a 503, not a 500
        logger.info("pod_relay.turn_unreachable %s", type(exc).__name__)
        return 503, {"detail": "pod unreachable"}
    if 300 <= getattr(response, "status_code", 502) < 400:
        return 502, {"detail": "pod redirect refused"}
    try:
        answer = response.json()
    except Exception:  # noqa: BLE001
        answer = {"detail": "pod returned a non-JSON body"}
    return getattr(response, "status_code", 502), answer


async def relay_pod_info(
    *,
    hushh_id: str,
    user_id: str,
    registry: Optional[PersonalAgentRegistryRepo] = None,
    audit: Optional[PodAccessAuditService] = None,
    session: Any = None,
) -> dict:
    """Owner-authorized proxy to a pod's /pod/info. The only door to a pod.

    The testable core, injectable by keyword. The FastAPI route below is a thin
    shell so the request-parsed params never collide with these seams.
    """
    _require_enabled()
    repo = registry or PersonalAgentRegistryRepo()
    auditor = audit or PodAccessAuditService(registry=repo)

    # Ownership check, audited both ways. A read scope + the pod agent id are what
    # authorize_owner_read expects; it verifies the caller owns THIS hushh_id.
    try:
        await auditor.authorize_owner_read(
            user_id=user_id,
            agent_id=PERSONAL_AGENT_ID,
            scope=ConsentScope.PKM_READ.value,
            hushh_id=hushh_id,
            request_id=f"relay-info:{hushh_id}",
        )
    except PodAccessDenied as exc:
        # One shape for every denial -- owner mismatch, no row, not provisioned --
        # so the relay is not an oracle for which HusshIDs exist.
        logger.info("pod_relay.denied reason=%s", str(exc))
        raise HTTPException(status_code=403, detail="not authorized for this pod") from exc
    except PersonalAgentDisabledError as exc:
        raise HTTPException(status_code=404, detail="personal agent is not available") from exc

    row = await repo.get(user_id)
    url = _pod_url(row or {})
    if url is None:
        # Authorized, but the pod has no reachable address yet (still connecting).
        raise HTTPException(status_code=409, detail="pod is not reachable yet")

    status, body = await _proxy_get(url, "/pod/info", session=session)
    if status == 503:
        raise HTTPException(status_code=503, detail="pod unreachable")
    return {"hushhId": hushh_id, "podStatus": status, "pod": body}


async def relay_pod_model_diagnostic(
    *,
    hushh_id: str,
    user_id: str,
    model: str,
    location: str = "",
    registry: Optional[PersonalAgentRegistryRepo] = None,
    audit: Optional[PodAccessAuditService] = None,
    session: Any = None,
) -> dict:
    """Read-only model probe through info's owner, audit and registry authority.
    Only the pod's own identity can establish its provider reachability.
    """
    from urllib.parse import urlencode  # noqa: PLC0415

    _require_enabled()
    model = (model or "").strip()
    location = (location or "").strip()
    if not model or len(model) > 96:
        raise HTTPException(status_code=400, detail="model is required")
    repo = registry or PersonalAgentRegistryRepo()
    auditor = audit or PodAccessAuditService(registry=repo)
    try:
        await auditor.authorize_owner_read(
            user_id=user_id,
            agent_id=PERSONAL_AGENT_ID,
            scope=ConsentScope.PKM_READ.value,
            hushh_id=hushh_id,
            request_id=f"relay-diag-model:{hushh_id}",
        )
    except PodAccessDenied as exc:
        logger.info("pod_relay.denied reason=%s", str(exc))
        raise HTTPException(status_code=403, detail="not authorized for this pod") from exc
    except PersonalAgentDisabledError as exc:
        raise HTTPException(status_code=404, detail="personal agent is not available") from exc
    row = await repo.get(user_id)
    url = _pod_url(row or {})
    if url is None:
        raise HTTPException(status_code=409, detail="pod is not reachable yet")
    query = urlencode({"model": model, **({"location": location} if location else {})})
    status, body = await _proxy_get(
        url,
        f"/pod/diagnostics/model?{query}",
        session=session,
        timeout=_MODEL_DIAGNOSTIC_TIMEOUT_SECONDS,
    )
    if status == 503:
        raise HTTPException(status_code=503, detail="pod unreachable")
    return {"hushhId": hushh_id, "podStatus": status, "diagnostic": body}


@router.get("/{hushh_id}/diagnostics/model")
async def relay_pod_model_diagnostic_route(
    hushh_id: str = Path(..., min_length=1, max_length=128),
    model: str = Query(..., min_length=1, max_length=96),
    location: str = Query(default="", max_length=64),
    user_id: str = Depends(require_firebase_auth),
) -> dict:
    """The private relay: can the person's own pod reach a model on their own Vertex?"""
    return await relay_pod_model_diagnostic(
        hushh_id=hushh_id, user_id=user_id, model=model, location=location
    )


@router.get("/{hushh_id}/info")
async def relay_pod_info_route(
    hushh_id: str = Path(..., min_length=1, max_length=128),
    user_id: str = Depends(require_firebase_auth),
) -> dict:
    """The private relay: owner-authorized proxy to a pod's /pod/info."""
    return await relay_pod_info(hushh_id=hushh_id, user_id=user_id)


# -- the turn -----------------------------------------------------------------
#
# The last link in the chain. Everything before this made a pod EXIST and be
# reachable; this is what lets a person's message reach the agent running on it.
#
# Non-streaming, matching `api/routes/one/pod_turn.py` on purpose. That route
# collects its events into one response precisely so a First Light failure is
# attributable to the agent running in a pod rather than to transport. Streaming
# through the relay is its own set of failure modes and changing two contracts at
# once would make the first real failure ambiguous, which is the whole thing this
# ordering exists to avoid.


class PodTurnRelayRequest(BaseModel):
    message: str = Field(..., min_length=1, max_length=8000)
    conversation_id: str = Field(default="pod-first-light", alias="conversationId", max_length=128)
    timezone: Optional[str] = Field(default=None, max_length=64)
    # The OWNER'S model key, carried through from the browser. The hub does not
    # hold it -- it lives in the person's own vault, decrypted client-side -- and
    # `exclude=True` keeps it out of every serialisation of this model, so it
    # cannot reach a log line by being part of a request dump.
    runtime_credential: Optional[str] = Field(
        default=None, alias="runtimeCredential", max_length=12000, exclude=True
    )
    runtime_credential_transport: str = Field(
        default="developer_api", alias="runtimeCredentialTransport", max_length=32
    )
    runtime_provider: Optional[str] = Field(default=None, alias="runtimeProvider", max_length=32)
    puppy_device_id: Optional[str] = Field(default=None, alias="puppyDeviceId", max_length=128)
    vertex_project: Optional[str] = Field(default=None, alias="vertexProject", max_length=30)
    vertex_location: Optional[str] = Field(default=None, alias="vertexLocation", max_length=64)
    # The owner's consented turn projection, decrypted client-side from their own
    # unlocked vault -- the SAME value the browser already computes and already
    # sends to the hub on every Agent Chat turn.
    #
    # This is what makes a pod turn grounded without the pod holding PKM or reaching
    # Postgres, and it preserves Zero Knowledge exactly: the projection is opened by
    # the owner's key on the owner's device, and the hub is a courier for a value it
    # could already see on the hub path.
    #
    # `exclude=True` for the same reason as the credential above: it is the person's
    # holdings, and a request dump must not be able to carry it into a log line.
    # Match the hub's bounded memory field so a complete V1 document cannot
    # be 422'd here and surface as an opaque relay refusal.
    pkm_context: Optional[str] = Field(
        default=None, alias="pkmContext", max_length=128_000, exclude=True
    )
    # The recent conversation turns, carried from the browser so the pod has the
    # thread the hub would have had from its database. Without it the pod seeded
    # an empty history and lost within-conversation continuity (a follow-up could
    # forget the immediately-prior turn). Memory-only by the same discipline as
    # the projection above: `exclude=True` keeps it out of every serialisation so
    # a request dump cannot carry the person's conversation into a log, and the
    # pod caps it (last 20, user/assistant only, 4000 chars each) exactly as the
    # hub runner does. It is the person's own words, couriered, never stored here.
    history: Optional[list[dict[str, str]]] = Field(default=None, exclude=True)

    model_config = ConfigDict(populate_by_name=True)


def _not_ready(status: str) -> HTTPException:
    """A typed refusal that says WHICH not-ready this is.

    The relay used to answer a bare 409 "pod is not reachable yet", and the primary
    surface rendered that as an opaque error frame -- during the exact window
    between a person connecting their AI key and their agent being finished, which
    is when they are most likely to think the product is broken.

    The code is stable for the client to branch on; the status is the real registry
    state, so the UI can say "starting up" rather than "something went wrong".
    """
    if status == "migrating":
        # Its own code and its own sentence, because this is the one not-ready
        # state that is GOING somewhere. "Starting up" would be false and would
        # invite a retry loop against a pod that is deliberately frozen while its
        # log is exported -- and the export's single-writer assumption is exactly
        # what the freeze makes true.
        return HTTPException(
            status_code=409,
            detail={
                "code": "AGENT_MIGRATING",
                "status": status,
                "message": "Your agent is moving to your cloud. This takes a minute or two.",
            },
        )
    return HTTPException(
        status_code=409,
        detail={
            "code": "AGENT_NOT_READY",
            "status": status or "unknown",
        },
    )


_STANDING_DATA_DOORS: tuple[tuple[str, ConsentScope, str, str], ...] = (
    (
        "marketplace",
        ConsentScope.CAP_PKM_MARKETPLACE_VIEW,
        "marketplace_view",
        "Read publication metadata and potential marketplace earnings",
    ),
    (
        "nav",
        ConsentScope.AGENT_NAV_REVIEW,
        "nav_review",
        "Review your active and previous consent grants",
    ),
    (
        "email",
        ConsentScope.CAP_EMAIL_INBOX_VIEW,
        "email_inbox_view",
        "Read a summary of your inbox to answer email questions",
    ),
    (
        "calendar",
        ConsentScope.CAP_CALENDAR_EVENTS_VIEW,
        "calendar_events_view",
        "Read your upcoming calendar events to answer schedule questions",
    ),
    (
        ConsentScope.CAP_LOCATION_LIVE_SHARE.value,
        ConsentScope.CAP_LOCATION_LIVE_SHARE,
        "location_live_share",
        "Propose a public location link for your confirmation",
    ),
)


async def issue_pod_data_door_grants(
    user_id: str,
    *,
    door_grants: Any = None,
    observed_row: dict[str, Any] | None = None,
) -> dict[str, str]:
    """Separate invocation/read grants shared by text and Live pod transports."""
    if observed_row is not None:
        from hushh_mcp.services.personal_agent_hosting import resolve_observed_hosting_mode

        mode = await resolve_observed_hosting_mode(
            user_id=user_id, row=observed_row, registry_read_ok=True
        )
    else:
        from hushh_mcp.services.personal_agent_hosting import get_owner_hosting_mode

        mode = await get_owner_hosting_mode(user_id)
    if mode in {"byoc", "pending", "unplaced", "hussh_pods"}:
        return {}
    if mode != "shared":
        raise HTTPException(503, detail={"code": "AGENT_HOSTING_UNAVAILABLE"})

    door_enabled = bool(pod_data_door_enabled())
    from hushh_mcp.services.personal_agent_grant_service import (
        PersonalAgentGrantService,
        get_cached_standing_door_grants,
        set_cached_standing_door_grants,
    )

    if door_grants is None:
        cached = get_cached_standing_door_grants(user_id, door_enabled=door_enabled)
        if cached is not None:
            return {str(k): str(v) for k, v in cached.items()}

    service = PersonalAgentGrantService()
    tasks: list[tuple[str, Any]] = [
        (
            "invoke",
            service.issue_or_reuse_standing_scope(
                user_id,
                scope=ConsentScope.CAP_ONE_INVOKE,
                grant_kind="one_invoke",
                scope_description="Delegate your requests to the private agent's shared specialists",
            ),
        )
    ]
    if door_enabled:
        door_issuer = door_grants or service.issue_or_reuse_standing_location_view
        tasks.append(("location", door_issuer(user_id)))
        for door_key, scope, grant_kind, scope_description in _STANDING_DATA_DOORS:
            tasks.append(
                (
                    door_key,
                    service.issue_or_reuse_standing_scope(
                        user_id,
                        scope=scope,
                        grant_kind=grant_kind,
                        scope_description=scope_description,
                    ),
                )
            )

    results = await asyncio.gather(*(coro for _, coro in tasks), return_exceptions=True)
    data_door_grants: dict[str, str] = {}
    for (door_key, _), outcome in zip(tasks, results, strict=True):
        if isinstance(outcome, BaseException):
            logger.info(
                "pod_relay.data_door_grant_skipped door=%s %s",
                door_key,
                type(outcome).__name__,
            )
            continue
        if not isinstance(outcome, Mapping):
            continue
        token = str(outcome.get("token") or "")
        if token:
            data_door_grants[door_key] = token

    if door_grants is None and data_door_grants:
        set_cached_standing_door_grants(user_id, door_enabled=door_enabled, grants=data_door_grants)
    return data_door_grants


async def relay_pod_turn(
    *,
    hushh_id: str,
    user_id: str,
    payload: PodTurnRelayRequest,
    registry: Optional[PersonalAgentRegistryRepo] = None,
    audit: Optional[PodAccessAuditService] = None,
    grants: Any = None,
    door_grants: Any = None,
    correlation: Optional[dict[str, str]] = None,
    session: Any = None,
) -> dict:
    """Owner-authorized turn against a person's own pod."""
    _require_enabled()
    if str(payload.runtime_provider or "").strip().lower() == "puppy":
        raise HTTPException(
            status_code=403,
            detail={
                "code": "PUPPY_DIRECT_BYOC_SESSION_REQUIRED",
                "message": "Puppy inference requires a direct session on the owner's BYOC pod.",
            },
        )
    repo = registry or PersonalAgentRegistryRepo()
    auditor = audit or PodAccessAuditService(registry=repo)

    try:
        await auditor.authorize_owner_read(
            user_id=user_id,
            agent_id=PERSONAL_AGENT_ID,
            scope=ConsentScope.PKM_READ.value,
            hushh_id=hushh_id,
            request_id=f"relay-turn:{hushh_id}",
        )
    except PodAccessDenied as exc:
        # Same single shape as the info relay: never an oracle for which HusshIDs
        # exist, and never a hint about whose pod this is.
        logger.info("pod_relay.turn_denied reason=%s", str(exc))
        raise HTTPException(status_code=403, detail="not authorized for this pod") from exc
    except PersonalAgentDisabledError as exc:
        raise HTTPException(status_code=404, detail="personal agent is not available") from exc

    row = await repo.get(user_id) or {}
    _refuse_own_cloud(row)
    # A frozen pod still HAS a url, so the url check would serve a turn into a log
    # being exported: read the freeze from status before anything touches the pod.
    if str(row.get("status") or "") == "migrating":
        raise _not_ready("migrating")
    url = _pod_url(row)
    if url is None:
        raise _not_ready(str(row.get("status") or ""))

    # The consent token is minted HERE, server-side, and is a `pkm.read` grant
    # bound to the personal-agent identity. It is never accepted from the caller:
    # a client-supplied token is a client-chosen authority, and the one token a
    # browser actually holds is `vault.owner` -- the master grant, which would give
    # the pod everything.
    issuer = grants
    if issuer is None:
        from hushh_mcp.services.personal_agent_grant_service import (  # noqa: PLC0415
            PersonalAgentGrantService,
        )

        issuer = PersonalAgentGrantService().issue_or_reuse_standing_pkm_read
    try:
        grant = await issuer(user_id)
    except PersonalAgentDisabledError as exc:
        raise HTTPException(status_code=404, detail="personal agent is not available") from exc
    except Exception as exc:  # noqa: BLE001 - no grant means no turn, and say so plainly
        logger.warning("pod_relay.grant_failed %s", type(exc).__name__)
        raise HTTPException(
            status_code=503, detail="could not authorize your agent to read for you"
        ) from exc

    # The data-door grants: standing, owner-visible, revocable scopes that let a
    # keyless pod READ a DB-backed specialist THROUGH the hub broker. Minted here,
    # server-side, exactly like the pkm.read grant and never accepted from the
    # caller. Best-effort by design: unlike pkm.read (no grant, no turn), a
    # location grant that cannot be minted just means the pod falls back to
    # runtime_unavailable for location -- today's DB-wall behaviour -- so a mint
    # failure must degrade the read, never fail the turn. Behind the flag: off,
    # no grant is couriered and the pod cannot reach the door at all.
    data_door_grants = await issue_pod_data_door_grants(user_id, door_grants=door_grants)

    body: dict[str, Any] = {
        "message": payload.message,
        "conversationId": payload.conversation_id,
        "timezone": payload.timezone,
        "runtimeCredential": payload.runtime_credential,
        "runtimeCredentialTransport": payload.runtime_credential_transport,
        "runtimeProvider": payload.runtime_provider,
        "puppyDeviceId": payload.puppy_device_id,
        "vertexProject": payload.vertex_project,
        "vertexLocation": payload.vertex_location,
        "pkmContext": payload.pkm_context,
        # Forwarded memory-only, exactly as pkmContext is: the pod seeds it into
        # the turn and holds nothing after. Absent stays absent (an older webapp
        # sends none -> today's empty-history behaviour).
        "history": payload.history or [],
        # The per-specialist scope tokens the pod couriers back to the broker to
        # read. Empty unless the flag is on and a grant minted.
        "dataDoorGrants": data_door_grants,
    }
    status, answer = await _proxy_post(
        url,
        "/api/one/pod/turn",
        body=body,
        consent_token=str(grant.get("token") or ""),
        correlation=correlation,
        session=session,
    )
    if status == 503:
        raise HTTPException(status_code=503, detail="your agent is not answering right now")
    if status >= 400:
        # The pod's own refusal, forwarded with its shape intact. A pod that says
        # "connect an AI key first" (400) must not reach the person as a 500.
        raise HTTPException(status_code=status, detail=answer)

    # THE AUTHORITY HOP. The pod PROPOSED directives (intent, no id, no grant);
    # here -- and only here, on the DB-capable hub, for the authenticated owner --
    # they are superseded, re-validated, ledger-issued, and translated to the same
    # frames the hub chat route emits. Flag-gated: off, the pod's directives are
    # ignored exactly as today; on, the browser can act on them.
    from hushh_mcp.runtime_settings import pod_directive_transport_enabled  # noqa: PLC0415

    if isinstance(answer, dict):
        # The authority hop is the ONLY source of "frames". A compromised pod
        # could return its own "frames" array; strip it UNCONDITIONALLY (in both
        # flag states) so a forged card can never reach the browser, then set it
        # only from the authorized translation when the flag is on. Defense in
        # depth: the browser never renders a frame the relay did not mint.
        answer = {k: v for k, v in answer.items() if k != "frames"}
        if pod_directive_transport_enabled():
            answer["frames"] = await _authorize_and_frame_directives(
                user_id=user_id,
                conversation_id=payload.conversation_id,
                answer=answer,
            )
    return {"hushhId": hushh_id, **(answer if isinstance(answer, dict) else {"pod": answer})}


async def _authorize_and_frame_directives(
    *, user_id: str, conversation_id: Optional[str], answer: dict[str, Any]
) -> list[dict[str, Any]]:
    """Authorize the pod's PROPOSED directives into browser-ready SSE frames.

    The security spine of pod directive transport. A pod cannot reach this code;
    only the relay can, and only for the authenticated owner. For each directive
    the pod proposed:

      * prior proposals for this conversation are superseded first (the
        server-side disarm the hub performs and the relay lacked until now -- a
        pod directive used to linger to its TTL);
      * an ``action`` directive is re-validated against the gateway (an unknown
        id yields no card), issued as a SINGLE-USE ledger entry with
        ``trusted_activation_required=True`` forced on (no direct-execute bypass),
        capped at one per turn;
      * a delegate/prompt directive carries no ledger entry -- it is a screen
        hint the owner's own session acts on.

    A directive therefore grants nothing the pod did not already have: the pod's
    only standing grant is ``pkm.read``, which actions never consult, and every
    action still executes only through the vault-owner-token-gated
    confirm/consume/settle path the pod cannot touch. A failed issue drops the
    CARD, never the answer -- the owner's model already billed for the turn. Logs
    carry ``action_id`` and outcome only, never slots or payload (slots can be
    holdings-derived).
    """
    from hushh_mcp.one_adk.text_runtime import OneTextDirective  # noqa: PLC0415
    from hushh_mcp.services.action_directive_ledger import (  # noqa: PLC0415
        get_action_directive_store,
    )
    from hushh_mcp.services.action_gateway import get_action_gateway_action  # noqa: PLC0415
    from hushh_mcp.services.one_directive_frames import (  # noqa: PLC0415
        EXCLUDED_AGENT_CHAT_SPECIALISTS,
        one_directive_frames,
    )

    raw = answer.get("directives")
    if not isinstance(raw, list) or not raw:
        return []
    text = str(answer.get("text") or "")
    store = get_action_directive_store()

    if conversation_id:
        try:
            await store.cancel_open_for_conversation(
                user_id=user_id, conversation_id=conversation_id
            )
        except Exception:  # noqa: BLE001 - a failed supersede must not drop the answer
            logger.warning("pod_relay.directive_cancel_open_failed")

    frames: list[tuple[str, dict[str, Any]]] = []
    action_issued = False
    for item in raw:
        if not isinstance(item, dict):
            continue
        # kind is pod-supplied and untrusted; narrow it to the two the type
        # allows. Anything that is not an explicit "prompt" is treated as an
        # action (the only other path; a delegate directive renders as a
        # specialist regardless of kind, so the default never mis-routes it).
        kind: Literal["action", "prompt"] = "prompt" if item.get("kind") == "prompt" else "action"
        payload_value = item.get("payload")
        directive = OneTextDirective(
            kind=kind,
            payload=payload_value if isinstance(payload_value, dict) else {},
            delegate_agent_id=item.get("delegateAgentId"),
        )
        # A directive renders as a SPECIALIST card (no ledger) only when it names
        # a non-excluded delegate. The check must match how one_directive_frames
        # actually renders, not merely whether a delegate tag is present: the
        # translator renders an EXCLUDED delegate as an ACTION card, so a pod
        # tagging an action directive with an excluded delegate must NOT take the
        # ledger-free path. That was the hole -- it emitted a confirm-shaped card
        # with no directive_id, no ledger row, dodging the cap and the supersede.
        renders_as_specialist = bool(
            directive.delegate_agent_id
            and directive.delegate_agent_id not in EXCLUDED_AGENT_CHAT_SPECIALISTS
        )
        if renders_as_specialist or directive.kind != "action":
            frames.extend(one_directive_frames(directive, conversation_text=text))
            continue
        # Everything reaching here renders as an ACTION card and MUST carry a
        # single-use ledger entry, capped at one per turn.
        if action_issued:
            continue  # one action directive per turn, mirroring the hub cap
        action_id = str(directive.payload.get("actionId") or "").strip()
        action = get_action_gateway_action(action_id)
        if action is None or not conversation_id:
            logger.info(
                "pod_relay.directive_dropped action_id=%s outcome=unknown_action", action_id
            )
            continue
        try:
            issued = await store.issue(
                user_id=user_id,
                channel="typed_chat",
                conversation_id=conversation_id,
                action_id=action_id,
                context_revision=f"conversation:{conversation_id}",
                action_contract=action,
                slots=directive.payload.get("slots")
                if isinstance(directive.payload.get("slots"), dict)
                else {},
                trusted_activation_required=True,
            )
        except Exception:  # noqa: BLE001 - a failed issue drops the CARD, never the answer
            logger.warning(
                "pod_relay.directive_issue_failed action_id=%s outcome=dropped", action_id
            )
            continue
        action_issued = True
        frames.extend(
            one_directive_frames(
                directive,
                conversation_text=text,
                directive_id=issued.directive_id,
                conversation_id=conversation_id,
                context_revision=issued.context_revision,
                expires_at=issued.expires_at.isoformat(),
            )
        )
        logger.info("pod_relay.directive_issued action_id=%s outcome=issued", action_id)
    return [{"event": name, "data": data} for name, data in frames]


@router.post("/{hushh_id}/turn")
async def relay_pod_turn_route(
    request: Request,
    payload: PodTurnRelayRequest = Body(...),
    hushh_id: str = Path(..., min_length=1, max_length=128),
    user_id: str = Depends(hub_content_firebase),
) -> dict:
    """Run one turn on this person's own pod."""
    return await relay_pod_turn(
        hushh_id=hushh_id,
        user_id=user_id,
        payload=payload,
        # Only the route has the inbound request, and only the inbound request has
        # the ids the browser minted. Resolved here rather than inside the relay so
        # the testable core stays free of a framework object.
        correlation=_correlation_headers(request),
    )


async def direct_chat_grants(
    *, hushh_id: str, user_id: str, registry=None, audit=None, bindings=None, issuer=None
) -> dict:
    """Issue existing specialist scopes without accepting conversation content.

    These remain owner-visible, revocable standing grants, not turn-scoped tokens.
    Incarnation checks fence an issuance race; they do not change token semantics.
    """
    from hushh_mcp.services.pod_access_audit import _owner_binding_denials
    from hushh_mcp.services.pod_binding_service import PodBindingError, PodBindingService

    _require_enabled()
    repo = registry or PersonalAgentRegistryRepo()
    auditor = audit or PodAccessAuditService(registry=repo)
    try:
        if audit is None:
            _, before_row = await auditor.authorize_owner_read_with_row(
                user_id=user_id,
                agent_id=PERSONAL_AGENT_ID,
                scope=ConsentScope.PKM_READ.value,
                hushh_id=hushh_id,
                request_id=f"chat-grants:{hushh_id}",
            )
            before = before_row or {}
        else:
            await auditor.authorize_owner_read(
                user_id=user_id,
                agent_id=PERSONAL_AGENT_ID,
                scope=ConsentScope.PKM_READ.value,
                hushh_id=hushh_id,
                request_id=f"chat-grants:{hushh_id}",
            )
            before = await repo.get(user_id) or {}
    except PodAccessDenied:
        raise HTTPException(403, detail={"code": "POD_OWNER_REQUIRED"}) from None
    uid = (before.get("backend_metadata") or {}).get("serviceUid")
    if _owner_binding_denials(before, hushh_id) or not uid:
        raise _not_ready(str(before.get("status") or ""))
    try:
        if bindings is None:
            endpoint = await PodBindingService(registry=repo, audit=auditor).endpoint(
                user_id=user_id,
                authorized_row=before,
            )
        else:
            endpoint = await bindings.endpoint(user_id=user_id)
    except PodBindingError as exc:
        raise HTTPException(exc.status, detail={"code": exc.code}) from None
    if issuer is None:
        grants = await issue_pod_data_door_grants(user_id, observed_row=before)
    else:
        grants = await issuer(user_id)
    after = await repo.get(user_id) or {}
    metadata = after.get("backend_metadata") or {}
    if (
        _owner_binding_denials(after, hushh_id)
        or metadata.get("serviceUid") != uid
        or metadata.get("directReadiness")
        != (before.get("backend_metadata") or {}).get("directReadiness")
        or metadata.get("ingress") != "direct"
        or after.get("pod_key_id") != endpoint.get("podKeyId")
        or _canonical_pod_url(after) != endpoint.get("url")
    ):
        raise HTTPException(409, detail={"code": "POD_ASSIGNMENT_CHANGED"})
    return {"endpoint": endpoint, "dataDoorGrants": grants}


@router.post("/{hushh_id}/chat-grants")
async def direct_chat_grants_route(
    request: Request,
    hushh_id: str = Path(..., min_length=1, max_length=128),
    user_id: str = Depends(require_firebase_auth),
):
    from fastapi.responses import JSONResponse

    # This door accepts no task payload, key, prompt, or user-selected scope.
    async for chunk in request.stream():
        if chunk:
            raise HTTPException(400, detail={"code": "POD_CHAT_GRANTS_BODY_REFUSED"})
    result = await direct_chat_grants(hushh_id=hushh_id, user_id=user_id)
    return JSONResponse(result, headers={"Cache-Control": "no-store"})


async def direct_live_grants(
    *,
    hushh_id: str,
    user_id: str,
    registry=None,
    audit=None,
    bindings=None,
    issuer=None,
    consent_issuer=None,
) -> dict:
    """Issue a scoped standing pkm.read grant and data-door grants for direct pod Live Voice.

    Browsers only hold the master ``vault.owner`` token, which must never be forwarded
    to a personal pod. This body-less owner door reuses the same assignment-race fencing
    and single audit entry as ``direct_chat_grants`` while minting the server-scoped
    ``pkm.read`` grant required by ``PodLiveSession.require_access``.
    """
    from hushh_mcp.services.pod_access_audit import _owner_binding_denials
    from hushh_mcp.services.pod_binding_service import PodBindingError, PodBindingService

    _require_enabled()
    repo = registry or PersonalAgentRegistryRepo()
    auditor = audit or PodAccessAuditService(registry=repo)
    try:
        if audit is None:
            _, before_row = await auditor.authorize_owner_read_with_row(
                user_id=user_id,
                agent_id=PERSONAL_AGENT_ID,
                scope=ConsentScope.PKM_READ.value,
                hushh_id=hushh_id,
                request_id=f"live-grants:{hushh_id}",
            )
            before = before_row or {}
        else:
            await auditor.authorize_owner_read(
                user_id=user_id,
                agent_id=PERSONAL_AGENT_ID,
                scope=ConsentScope.PKM_READ.value,
                hushh_id=hushh_id,
                request_id=f"live-grants:{hushh_id}",
            )
            before = await repo.get(user_id) or {}
    except PodAccessDenied:
        raise HTTPException(403, detail={"code": "POD_OWNER_REQUIRED"}) from None
    uid = (before.get("backend_metadata") or {}).get("serviceUid")
    if _owner_binding_denials(before, hushh_id) or not uid:
        raise _not_ready(str(before.get("status") or ""))
    try:
        if bindings is None:
            endpoint = await PodBindingService(registry=repo, audit=auditor).endpoint(
                user_id=user_id,
                authorized_row=before,
            )
        else:
            endpoint = await bindings.endpoint(user_id=user_id)
    except PodBindingError as exc:
        raise HTTPException(exc.status, detail={"code": exc.code}) from None

    pkm_issuer = consent_issuer
    if pkm_issuer is None:
        from hushh_mcp.services.personal_agent_grant_service import (  # noqa: PLC0415
            PersonalAgentGrantService,
        )

        pkm_issuer = PersonalAgentGrantService().issue_or_reuse_standing_pkm_read
    try:
        pkm_grant = await pkm_issuer(user_id)
    except PersonalAgentDisabledError as exc:
        raise HTTPException(404, detail={"code": "PERSONAL_AGENT_UNAVAILABLE"}) from exc
    except PermissionError as exc:
        logger.warning("pod_relay.live_grant_reapproval_required %s", type(exc).__name__)
        if "renewal authority" in str(exc).lower():
            raise HTTPException(
                403, detail={"code": "POD_LIVE_CONSENT_REAPPROVAL_REQUIRED"}
            ) from None
        raise HTTPException(503, detail={"code": "POD_LIVE_CONSENT_UNAVAILABLE"}) from exc
    except Exception as exc:  # noqa: BLE001 - fail closed without a verified pkm.read grant
        logger.warning("pod_relay.live_grant_failed %s", type(exc).__name__)
        raise HTTPException(503, detail={"code": "POD_LIVE_CONSENT_UNAVAILABLE"}) from exc
    consent_token = str((pkm_grant or {}).get("token") or "").strip()
    if not consent_token:
        raise HTTPException(503, detail={"code": "POD_LIVE_CONSENT_UNAVAILABLE"})

    if issuer is None:
        grants = await issue_pod_data_door_grants(user_id, observed_row=before)
    else:
        grants = await issuer(user_id)
    after = await repo.get(user_id) or {}
    metadata = after.get("backend_metadata") or {}
    if (
        _owner_binding_denials(after, hushh_id)
        or metadata.get("serviceUid") != uid
        or metadata.get("directReadiness")
        != (before.get("backend_metadata") or {}).get("directReadiness")
        or metadata.get("ingress") != "direct"
        or after.get("pod_key_id") != endpoint.get("podKeyId")
        or _canonical_pod_url(after) != endpoint.get("url")
    ):
        raise HTTPException(409, detail={"code": "POD_ASSIGNMENT_CHANGED"})
    return {
        "endpoint": endpoint,
        "consentToken": consent_token,
        "dataDoorGrants": grants,
    }


@router.post("/{hushh_id}/live-grants")
async def direct_live_grants_route(
    request: Request,
    hushh_id: str = Path(..., min_length=1, max_length=128),
    user_id: str = Depends(require_firebase_auth),
):
    from fastapi.responses import JSONResponse

    # Body-less owner door: never accepts a prompt, audio, key, or caller-chosen scope.
    async for chunk in request.stream():
        if chunk:
            raise HTTPException(400, detail={"code": "POD_LIVE_GRANTS_BODY_REFUSED"})
    result = await direct_live_grants(hushh_id=hushh_id, user_id=user_id)
    return JSONResponse(result, headers={"Cache-Control": "no-store"})


# -- the learning loop's doors, beside the turn ----------------------------------
#
# Same three guards as the turn, same server-minted pkm.read grant, same URL
# from the registry row. A memory door is an OWNER door: nothing here is reachable
# without the Firebase identity that owns the HusshID, and every attempt is on
# the POD_ACCESS ledger through the audit service.


async def _owner_pod_target(
    *,
    hushh_id: str,
    user_id: str,
    request_id: str,
    registry: Optional[PersonalAgentRegistryRepo] = None,
    audit: Optional[PodAccessAuditService] = None,
    grants: Any = None,
    refuse_own_cloud: bool = False,
) -> tuple[str, str]:
    """Authorize the owner, resolve their pod URL, mint the pkm.read grant."""
    _require_enabled()
    repo = registry or PersonalAgentRegistryRepo()
    auditor = audit or PodAccessAuditService(registry=repo)
    try:
        await auditor.authorize_owner_read(
            user_id=user_id,
            agent_id=PERSONAL_AGENT_ID,
            scope=ConsentScope.PKM_READ.value,
            hushh_id=hushh_id,
            request_id=request_id,
        )
    except PodAccessDenied as exc:
        logger.info("pod_relay.memory_denied reason=%s", str(exc))
        raise HTTPException(status_code=403, detail="not authorized for this pod") from exc
    except PersonalAgentDisabledError as exc:
        raise HTTPException(status_code=404, detail="personal agent is not available") from exc
    row = await repo.get(user_id) or {}
    if refuse_own_cloud:
        _refuse_own_cloud(row)
    if str(row.get("status") or "") == "migrating":
        raise _not_ready("migrating")
    url = _pod_url(row)
    if url is None:
        raise _not_ready(str(row.get("status") or ""))
    issuer = grants
    if issuer is None:
        from hushh_mcp.services.personal_agent_grant_service import (  # noqa: PLC0415
            PersonalAgentGrantService,
        )

        issuer = PersonalAgentGrantService().issue_or_reuse_standing_pkm_read
    try:
        grant = await issuer(user_id)
    except PersonalAgentDisabledError as exc:
        raise HTTPException(status_code=404, detail="personal agent is not available") from exc
    except Exception as exc:  # noqa: BLE001 - no grant means no door, and say so plainly
        logger.warning("pod_relay.grant_failed %s", type(exc).__name__)
        raise HTTPException(
            status_code=503, detail="could not authorize your agent to read for you"
        ) from exc
    return url, str(grant.get("token") or "")


class PodConversationCloseRelayRequest(BaseModel):
    """The runtime triple of the conversation being closed; excluded from dumps."""

    runtime_credential: Optional[str] = Field(
        default=None, alias="runtimeCredential", max_length=12000, exclude=True
    )
    runtime_credential_transport: str = Field(
        default="developer_api", alias="runtimeCredentialTransport", max_length=32
    )
    runtime_provider: Optional[str] = Field(default=None, alias="runtimeProvider", max_length=32)
    puppy_device_id: Optional[str] = Field(default=None, alias="puppyDeviceId", max_length=128)
    vertex_project: Optional[str] = Field(default=None, alias="vertexProject", max_length=30)
    vertex_location: Optional[str] = Field(default=None, alias="vertexLocation", max_length=64)

    model_config = ConfigDict(populate_by_name=True)


async def relay_pod_conversation_close(
    *,
    hushh_id: str,
    user_id: str,
    conversation_id: str,
    payload: PodConversationCloseRelayRequest,
    registry: Optional[PersonalAgentRegistryRepo] = None,
    audit: Optional[PodAccessAuditService] = None,
    grants: Any = None,
    correlation: Optional[dict[str, str]] = None,
    session: Any = None,
) -> dict:
    """Owner-authorized conversation close against their own pod."""
    url, token = await _owner_pod_target(
        hushh_id=hushh_id,
        user_id=user_id,
        request_id=f"relay-close:{hushh_id}",
        registry=registry,
        audit=audit,
        grants=grants,
        refuse_own_cloud=True,
    )
    body: dict[str, Any] = {
        "runtimeCredential": payload.runtime_credential,
        "runtimeCredentialTransport": payload.runtime_credential_transport,
        "runtimeProvider": payload.runtime_provider,
        "puppyDeviceId": payload.puppy_device_id,
        "vertexProject": payload.vertex_project,
        "vertexLocation": payload.vertex_location,
    }
    status, answer = await _proxy_post(
        url,
        f"/api/one/pod/conversation/{conversation_id}/close",
        body=body,
        consent_token=token,
        correlation=correlation,
        session=session,
    )
    if status == 503:
        raise HTTPException(status_code=503, detail="your agent is not answering right now")
    if status >= 400:
        raise HTTPException(status_code=status, detail=answer)
    if isinstance(answer, dict):
        # The pod PROPOSES; the relay never mints a frame from a close. Strip any
        # frames unconditionally, exactly as the turn relay does.
        answer = {k: v for k, v in answer.items() if k != "frames"}
    return {"hushhId": hushh_id, **(answer if isinstance(answer, dict) else {"pod": answer})}


@router.post("/{hushh_id}/conversation/{conversation_id}/close")
async def relay_pod_conversation_close_route(
    request: Request,
    payload: PodConversationCloseRelayRequest = Body(default=PodConversationCloseRelayRequest()),
    hushh_id: str = Path(..., min_length=1, max_length=128),
    conversation_id: str = Path(..., min_length=1, max_length=128),
    user_id: str = Depends(hub_content_firebase),
) -> dict:
    """The person left the chat: let their pod review it on the conversation's model."""
    return await relay_pod_conversation_close(
        hushh_id=hushh_id,
        user_id=user_id,
        conversation_id=conversation_id,
        payload=payload,
        correlation=_correlation_headers(request),
    )


class PodMemoryRevokeRelayRequest(BaseModel):
    memory_ids: list[str] = Field(..., alias="memoryIds", min_length=1, max_length=50)
    reason_code: str = Field(default="owner_request", alias="reasonCode", max_length=32)

    model_config = ConfigDict(populate_by_name=True)


class PodMemoryProviderConsentRelayRequest(BaseModel):
    granted: bool

    model_config = ConfigDict(populate_by_name=True)


async def _relay_memory_post(
    *,
    hushh_id: str,
    user_id: str,
    path: str,
    body: dict[str, Any],
    request_id: str,
    registry: Optional[PersonalAgentRegistryRepo] = None,
    audit: Optional[PodAccessAuditService] = None,
    grants: Any = None,
    correlation: Optional[dict[str, str]] = None,
    session: Any = None,
) -> dict:
    url, token = await _owner_pod_target(
        hushh_id=hushh_id,
        user_id=user_id,
        request_id=request_id,
        registry=registry,
        audit=audit,
        grants=grants,
    )
    status, answer = await _proxy_post(
        url, path, body=body, consent_token=token, correlation=correlation, session=session
    )
    if status == 503:
        raise HTTPException(status_code=503, detail="your agent is not answering right now")
    if status >= 400:
        raise HTTPException(status_code=status, detail=answer)
    if isinstance(answer, dict):
        answer = {k: v for k, v in answer.items() if k != "frames"}
    return {"hushhId": hushh_id, **(answer if isinstance(answer, dict) else {"pod": answer})}


async def relay_pod_memory_revoke(
    *,
    hushh_id: str,
    user_id: str,
    payload: PodMemoryRevokeRelayRequest,
    registry: Optional[PersonalAgentRegistryRepo] = None,
    audit: Optional[PodAccessAuditService] = None,
    grants: Any = None,
    correlation: Optional[dict[str, str]] = None,
    session: Any = None,
) -> dict:
    """Owner-authorized revocation of named memories on their own pod."""
    return await _relay_memory_post(
        hushh_id=hushh_id,
        user_id=user_id,
        path="/api/one/pod/memory/revoke",
        body={"memoryIds": list(payload.memory_ids), "reasonCode": payload.reason_code},
        request_id=f"relay-memory-revoke:{hushh_id}",
        registry=registry,
        audit=audit,
        grants=grants,
        correlation=correlation,
        session=session,
    )


async def relay_pod_memory_provider_consent(
    *,
    hushh_id: str,
    user_id: str,
    payload: PodMemoryProviderConsentRelayRequest,
    registry: Optional[PersonalAgentRegistryRepo] = None,
    audit: Optional[PodAccessAuditService] = None,
    grants: Any = None,
    provider_grants: Any = None,
    correlation: Optional[dict[str, str]] = None,
    session: Any = None,
) -> dict:
    """Mint the five-minute ``cap.memory.provider.process`` grant and hand it to the pod.

    Mirrors the Puppy inference grant: minted HERE, server-side, for the
    authenticated owner, never accepted from the caller, and bound to the
    personal-agent identity. The pod re-verifies it against the same authority
    before recording the durable consent in its own log. A withdrawal mints nothing.
    """
    body: dict[str, Any] = {"granted": bool(payload.granted)}
    if payload.granted:
        grant = await _issue_memory_provider_grant(user_id, provider_grants)
        body["providerConsentToken"] = grant["token"]
    return await _relay_memory_post(
        hushh_id=hushh_id,
        user_id=user_id,
        path="/api/one/pod/memory/provider-consent",
        body=body,
        request_id=f"relay-memory-consent:{hushh_id}",
        registry=registry,
        audit=audit,
        grants=grants,
        correlation=correlation,
        session=session,
    )


async def relay_pod_memory_status(
    *,
    hushh_id: str,
    user_id: str,
    registry: Optional[PersonalAgentRegistryRepo] = None,
    audit: Optional[PodAccessAuditService] = None,
    grants: Any = None,
    session: Any = None,
) -> dict:
    """Owner inspection of their pod's memory: counts and words, never content."""
    url, token = await _owner_pod_target(
        hushh_id=hushh_id,
        user_id=user_id,
        request_id=f"relay-memory-status:{hushh_id}",
        registry=registry,
        audit=audit,
        grants=grants,
    )
    client: Any = session
    if client is None:
        import requests  # type: ignore[import-untyped]  # noqa: PLC0415

        client = requests
    identity = await run_in_threadpool(_identity_token, url)
    if not identity:
        raise HTTPException(status_code=503, detail="pod identity unavailable")
    try:
        response = await run_in_threadpool(
            lambda: client.get(
                f"{url}/api/one/pod/memory/status",
                headers={"Authorization": f"Bearer {identity}", "X-Consent-Token": token},
                timeout=_INFO_TIMEOUT_SECONDS,
                allow_redirects=False,
            )
        )
    except Exception as exc:  # noqa: BLE001
        logger.info("pod_relay.memory_status_unreachable %s", type(exc).__name__)
        raise HTTPException(
            status_code=503, detail="your agent is not answering right now"
        ) from None
    status = getattr(response, "status_code", 502)
    if 300 <= status < 400:
        raise HTTPException(status_code=502, detail="pod redirect refused")
    try:
        answer = response.json()
    except Exception:  # noqa: BLE001
        answer = {"detail": "pod returned a non-JSON body"}
    if status >= 400:
        raise HTTPException(status_code=status, detail=answer)
    return {"hushhId": hushh_id, "memory": answer}


@router.post("/{hushh_id}/memory/revoke")
async def relay_pod_memory_revoke_route(
    request: Request,
    payload: PodMemoryRevokeRelayRequest = Body(...),
    hushh_id: str = Path(..., min_length=1, max_length=128),
    user_id: str = Depends(require_firebase_auth),
) -> dict:
    return await relay_pod_memory_revoke(
        hushh_id=hushh_id,
        user_id=user_id,
        payload=payload,
        correlation=_correlation_headers(request),
    )


@router.post("/{hushh_id}/memory/provider-consent")
async def relay_pod_memory_provider_consent_route(
    request: Request,
    payload: PodMemoryProviderConsentRelayRequest = Body(...),
    hushh_id: str = Path(..., min_length=1, max_length=128),
    user_id: str = Depends(require_firebase_auth),
) -> dict:
    return await relay_pod_memory_provider_consent(
        hushh_id=hushh_id,
        user_id=user_id,
        payload=payload,
        correlation=_correlation_headers(request),
    )


@router.get("/{hushh_id}/memory/status")
async def relay_pod_memory_status_route(
    hushh_id: str = Path(..., min_length=1, max_length=128),
    user_id: str = Depends(require_firebase_auth),
) -> dict:
    return await relay_pod_memory_status(hushh_id=hushh_id, user_id=user_id)
