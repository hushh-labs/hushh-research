"""Calendar-only callback completion and signed Confidential Sandbox token bridge."""

import asyncio
import hashlib
import json
import logging
from datetime import UTC, datetime, timedelta
from typing import Any, Literal

from fastapi import APIRouter, Depends, Header, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field

from api.middleware import require_vault_owner_token, verify_user_id_match
from hushh_mcp.services.google_connection_cached_token import BearerLifetime
from hushh_mcp.services.google_connection_contract import CALENDAR_LIST_READ_SCOPE
from hushh_mcp.services.google_connection_service import (
    GoogleConnectionError,
    GoogleConnectionService,
    GoogleGrantRejected,
    _scopes_cover,
    get_google_connection_service,
)
from hushh_mcp.services.owner_placement_guard import hub_content_firebase

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api/one/google", tags=["One Google"])


class GoogleTransitionPrepare(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    user_id: str = Field(min_length=1, max_length=256)
    client_profile: Literal["hussh_ios", "hussh_android", "hussh_web", "hussh_uat_mail_web"]
    # Old clients send confirmed. Its value never authorizes a disconnect.
    confirmed: bool = False
    # New clients include this field so revoke-first servers reject their request.
    connect_first: bool = True


@router.post("/connect/transition/prepare")
async def prepare_transition(
    payload: GoogleTransitionPrepare, owner: dict = Depends(require_vault_owner_token)
):
    from hushh_mcp.services.google_connector_transition import (  # noqa: PLC0415
        TransitionRefused,
        get_google_connector_transition_service,
    )

    verify_user_id_match(str(owner.get("user_id") or ""), payload.user_id)
    if not payload.connect_first:
        raise HTTPException(status_code=422, detail={"code": "GOOGLE_TRANSITION_INVALID"})
    try:
        return await get_google_connector_transition_service().prepare(
            owner=payload.user_id, profile=payload.client_profile, confirmed=payload.confirmed
        )
    except TransitionRefused as error:
        raise HTTPException(status_code=error.status, detail={"code": error.code}) from None
    except Exception:
        raise HTTPException(
            status_code=503, detail={"code": "GOOGLE_TRANSITION_UNAVAILABLE"}
        ) from None


@router.post("/connect/transition/complete")
async def complete_transition(request: Request, authorization: str | None = Header(default=None)):
    from api.routes.one.pod_identity_auth import verify_pod_request  # noqa: PLC0415
    from hushh_mcp.services.google_connector_transition import (  # noqa: PLC0415
        TransitionMutation,
        TransitionRefused,
        get_google_connector_transition_service,
    )

    principal = await verify_pod_request(request, authorization, owner_bound=True)
    if principal is None or not principal.signed or principal.standby:
        raise HTTPException(status_code=403, detail={"code": "GOOGLE_TRANSITION_POD_MISMATCH"})
    try:
        raw = await request.body()
        if len(raw) > 8192:
            raise ValueError
        payload = TransitionMutation.model_validate_json(raw)
    except ValueError:
        raise HTTPException(status_code=422, detail={"code": "GOOGLE_TRANSITION_INVALID"}) from None
    try:
        return await get_google_connector_transition_service().mutate(principal, payload)
    except TransitionRefused as error:
        raise HTTPException(status_code=error.status, detail={"code": error.code}) from None
    except Exception:
        raise HTTPException(
            status_code=503, detail={"code": "GOOGLE_TRANSITION_UNAVAILABLE"}
        ) from None


class GoogleConnectComplete(BaseModel):
    model_config = ConfigDict(extra="forbid")
    user_id: str = Field(min_length=1, max_length=256)
    code: str = Field(min_length=1, max_length=2048)
    state: str = Field(min_length=1, max_length=1024)
    redirect_uri: str | None = Field(default=None, max_length=2048)


@router.post("/connect/complete")
async def complete_connect(
    payload: GoogleConnectComplete, owner: str = Depends(hub_content_firebase)
):
    verify_user_id_match(owner, payload.user_id)
    try:
        return await get_google_connection_service().complete(
            user_id=owner,
            code=payload.code,
            state=payload.state,
            redirect_uri=payload.redirect_uri,
            # The generic Drive route is retired. Bind this compatibility
            # callback to Calendar before a provider code can be exchanged.
            expected_service="calendar",
        )
    except GoogleConnectionError as error:
        raise HTTPException(
            status_code=error.status_code,
            detail={"code": "GOOGLE_CONNECTION_ERROR", "message": str(error)},
        ) from None
    except Exception:
        logger.warning("one.google.completion_unavailable")
        raise HTTPException(
            status_code=503,
            detail={
                "code": "GOOGLE_CONNECTION_UNAVAILABLE",
                "message": "Google connection could not be completed. Please try again.",
            },
        ) from None


class PodGoogleAccessTokenRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, populate_by_name=True)
    action: Literal["grant", "access_token", "accounts", "calendar_review", "sign_in_check"] = (
        "access_token"
    )
    calendar_review: dict | None = None
    private_inventory: dict | None = Field(default=None, max_length=3)
    service: Literal["calendar", "gmail", "drive"]
    level: Literal["read", "manage", "read_calendar_list"] = "read"
    account_id: str = Field(default="default", alias="accountId", max_length=128)
    force_refresh: bool = Field(default=False, alias="forceRefresh")


def _normalize_calendar_scopes(raw_scopes: list[str]) -> list[str]:
    granted = set(raw_scopes)
    expanded = granted.copy()
    # The Pod matches literal scopes. Prefer the strongest covered set so ordinary
    # writable grants keep the same digest without a redundant read-only scope.
    for required in (
        set(GoogleConnectionService.scopes("calendar", "manage")),
        set(GoogleConnectionService.scopes("calendar", "read")),
    ):
        if _scopes_cover(granted, required):
            expanded.update(required)
            break
    if _scopes_cover(granted, {CALENDAR_LIST_READ_SCOPE}):
        expanded.add(CALENDAR_LIST_READ_SCOPE)
    return sorted(expanded)


def _drive_grant_scopes(credential: dict, *, level: str | None) -> list[str]:
    """Project the sealed grant, keeping Picker access separate from account access."""
    from hushh_mcp.services.google_drive_oauth_contract import DRIVE_FILE_SCOPE
    from hushh_mcp.services.pod_connector_credential_seal import IDENTITY_SCOPES, allowed_scopes
    from hushh_mcp.services.pod_connector_tokens import ConnectorTokenError, required_scopes

    raw = credential.get("grantedScopes")
    allowed = allowed_scopes("drive") | {DRIVE_FILE_SCOPE}
    if (
        not isinstance(raw, list)
        or not all(isinstance(item, str) and item in allowed for item in raw)
        or len(raw) != len(set(raw))
    ):
        raise HTTPException(403, detail={"code": "SCOPE_NOT_GRANTED"})
    scopes = sorted(set(raw) - IDENTITY_SCOPES)
    profile = credential.get("profile", "selected")
    if profile == "selected" and scopes == [DRIVE_FILE_SCOPE] and level is None:
        return scopes
    if profile != "live":
        raise HTTPException(403, detail={"code": "SCOPE_NOT_GRANTED"})
    try:
        required_scopes("drive", level or "read", tuple(scopes))
    except ConnectorTokenError:
        raise HTTPException(403, detail={"code": "SCOPE_NOT_GRANTED"}) from None
    return scopes


async def _prior_mail_or_calendar(owner_id: str, pod_id: str, service: str) -> dict[str, Any]:
    """Match the broker's default account without issuing tokens or returning identity."""
    from hushh_mcp.services.pod_connector_connect import google_login_constraints

    if service == "gmail":
        from hushh_mcp.services.gmail_receipts_service import get_gmail_receipts_service

        result = await get_gmail_receipts_service()._execute_raw_async(
            """SELECT google_sub, scope_csv FROM kai_gmail_connections
               WHERE user_id = :user_id AND status = 'connected' AND revoked = FALSE""",
            {"user_id": owner_id},
        )
        if result.data:
            row = result.data[0]
            subject = str(row.get("google_sub") or "").strip()
            if not subject:
                raise HTTPException(409, detail={"code": "ACCOUNT_UNVERIFIED"})
            constraints: dict[str, Any] = google_login_constraints(
                pod_id,
                service,
                hashlib.sha256(subject.encode()).hexdigest(),
                str(row.get("scope_csv") or "").replace(",", " ").split(),
            )
            return constraints
    inventory = await get_google_connection_service().calendar_accounts_status(
        user_id=owner_id, include_pictures=False
    )
    accounts = [item for item in inventory["accounts"] if item["connected"]]
    if service == "calendar":
        # Local inventory supersedes the entire legacy Calendar list, including extras.
        if any(item["account_id"] != "default" for item in accounts):
            return {"status": "additional_calendars"}
    else:
        # Without a primary Gmail grant, the broker uses the first Mail-enabled calendar.
        accounts = [
            item
            for item in accounts
            if item["account_id"] != "default" and item.get("gmail_read_enabled")
        ]
    if not accounts:
        return {"status": "absent"}
    account = accounts[0]
    proof = account.get("provider_subject_sha256")
    if not isinstance(proof, str) or len(proof) != 64:
        raise HTTPException(409, detail={"code": "ACCOUNT_UNVERIFIED"})
    scopes = (
        _normalize_calendar_scopes(account["scope_csv"].replace(",", " ").split())
        if service == "calendar"
        else list(GoogleConnectionService.scopes("gmail", "read"))
    )
    constraints = google_login_constraints(pod_id, service, proof, scopes)
    return constraints


@router.post("/pod-access-token")
async def broker_pod_google_access_token(
    request: Request,
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    """Mint short-lived Google access tokens strictly for signed `hussh_pods` sandboxes."""
    from api.routes.one.pod_identity_auth import verify_pod_request  # noqa: PLC0415
    from hushh_mcp.services.personal_agent_hosting import get_owner_hosting_mode  # noqa: PLC0415
    from hushh_mcp.services.personal_agent_registry_repo import (  # noqa: PLC0415
        PersonalAgentRegistryRepo,
    )
    from hushh_mcp.services.pod_access_audit import (  # noqa: PLC0415
        resolve_serving_owner_hushh_id,
    )

    principal = await verify_pod_request(request, authorization, owner_bound=True)
    if principal is None or not principal.signed or principal.standby:
        raise HTTPException(status_code=403, detail={"code": "GOOGLE_POD_TOKEN_REFUSED"})

    try:
        raw = await request.body()
        if len(raw) > 4096:
            raise ValueError
        payload = PodGoogleAccessTokenRequest.model_validate_json(raw)
    except ValueError:
        raise HTTPException(status_code=422, detail={"code": "GOOGLE_POD_TOKEN_INVALID"}) from None

    registry = PersonalAgentRegistryRepo()
    try:
        reg_row = await registry.get_by_hushh_id(principal.hushh_id)
        owner_id = str((reg_row or {}).get("user_id") or "").strip()
        serving_id = (
            await resolve_serving_owner_hushh_id(owner_id, registry=registry) if owner_id else ""
        )
        mode = await get_owner_hosting_mode(owner_id) if owner_id else ""
    except Exception:
        raise HTTPException(
            status_code=503, detail={"code": "GOOGLE_POD_AUTHORITY_UNAVAILABLE"}
        ) from None

    if not owner_id or serving_id != principal.hushh_id or mode != "hussh_pods":
        raise HTTPException(status_code=403, detail={"code": "GOOGLE_POD_TOKEN_REFUSED"})

    acct = (payload.account_id or "default").strip() or "default"

    if payload.action == "sign_in_check":
        if acct != "default":
            raise HTTPException(422, detail={"code": "GOOGLE_POD_TOKEN_INVALID"})
        if payload.service in {"gmail", "calendar"}:
            return await _prior_mail_or_calendar(owner_id, principal.hushh_id, payload.service)
        # Drive uses the existing read-only observation below. Never request a refresh.

    if payload.action == "calendar_review":
        from hushh_mcp.services.calendar_booking_links import BookingLinks, OwnerRequest
        from hushh_mcp.services.google_connection_contract import (
            GoogleConnectionError as BookingError,
        )

        try:
            if payload.service == "calendar" and payload.calendar_review == {
                "action": "default_hours"
            }:
                from hushh_mcp.services.calendar_booking_store import saved_schedule

                saved = await saved_schedule(owner_id)
                return {"status": "ok", "data": saved.model_dump(mode="json") if saved else None}
            query = OwnerRequest.model_validate(payload.calendar_review)
            if payload.service != "calendar" or query.action not in {
                "schedules",
                "workspace",
                "review",
            }:
                raise HTTPException(403)
            private_inventory = None
            if payload.private_inventory is not None:
                from pydantic import TypeAdapter

                from hushh_mcp.services.calendar_availability_rules import Key
                from hushh_mcp.services.calendar_pod_booking import AccountProjection

                if query.action not in {"review", "workspace"} or query.schedule:
                    raise HTTPException(403)
                rows = TypeAdapter(dict[Key, AccountProjection]).validate_python(
                    payload.private_inventory
                )
                private_inventory = (
                    serving_id,
                    {key: account.model_dump() for key, account in rows.items()},
                )
            service = BookingLinks()
            result = (
                await service.owner(owner_id, query, private_inventory=private_inventory)
                if private_inventory is not None
                else await service.owner(owner_id, query)
            )
            return {"status": "ok", "data": result}
        except BookingError as exc:
            raise HTTPException(exc.status_code, detail={"code": exc.reason_code}) from None
        except ValueError:
            raise HTTPException(422) from None

    if payload.action == "accounts":
        svc = get_google_connection_service()
        if payload.service == "calendar":
            from hushh_mcp.services.google_calendar_account_status import calendar_account_capacity

            cal_status = await svc.calendar_accounts_status(
                user_id=owner_id, include_pictures=False
            )
            return {
                "status": "ok",
                "accounts": cal_status.get("accounts", []),
                "accountLimit": calendar_account_capacity(cal_status),
            }
        if payload.service == "gmail":
            from hushh_mcp.services.gmail_receipts_service import (  # noqa: PLC0415
                get_gmail_receipts_service,
            )

            gsvc = get_gmail_receipts_service()
            grow = await asyncio.to_thread(gsvc._fetch_connection_row, user_id=owner_id)
            mail_accounts: list[dict[str, Any]] = []
            if (
                grow
                and not grow.get("revoked")
                and str(grow.get("status") or "") in {"connected", "needs_reauth"}
            ):
                mail_accounts.append(
                    {
                        "account_id": "default",
                        "google_email": str(grow.get("google_email") or "") or None,
                        "status": str(grow.get("status") or "disconnected"),
                        "connected": str(grow.get("status") or "") == "connected",
                        "gmail_read_enabled": str(grow.get("status") or "") == "connected",
                    }
                )
            cal_status = await svc.calendar_accounts_status(
                user_id=owner_id, include_pictures=False
            )
            for item in cal_status.get("accounts", []):
                if not isinstance(item, dict) or item.get("account_id") == "default":
                    continue
                if item.get("gmail_read_enabled"):
                    mail_accounts.append(
                        {
                            "account_id": str(item["account_id"]),
                            "google_email": item.get("google_email"),
                            "status": str(item.get("status") or "connected"),
                            "connected": bool(item.get("connected")),
                            "gmail_read_enabled": True,
                        }
                    )
            return {"status": "ok", "accounts": mail_accounts, "accountLimit": 5}
        return {"status": "ok", "accounts": [], "accountLimit": 1}

    if payload.service == "calendar":
        svc = get_google_connection_service()
        try:
            state, email, scope_csv, binding = await svc.calendar_broker_grant(
                user_id=owner_id, account_id=acct
            )
        except HTTPException:
            raise
        except GoogleConnectionError as exc:
            raise HTTPException(
                status_code=exc.status_code,
                detail={"code": exc.reason_code or "GOOGLE_CONNECTION_ERROR"},
            ) from None
        except Exception as exc:  # noqa: BLE001 - never leak secrets/PII or uncaught 500
            logger.warning(
                "google.pod_access_token.calendar_status_failed error=%s", type(exc).__name__
            )
            raise HTTPException(
                status_code=503, detail={"code": "GOOGLE_POD_TOKEN_UNAVAILABLE"}
            ) from None
        # A linked but under-scoped account needs a new grant. Inventory
        # requests must be able to report this without issuing a bearer.
        if (
            payload.action == "grant"
            and state == "connected"
            and not binding
            and not _scopes_cover(
                set(scope_csv.replace(",", " ").split()),
                set(GoogleConnectionService.scopes("calendar", "read")),
            )
        ):
            state = "needs_reauth"
        if state != "connected":
            if state == "needs_reauth":
                return {
                    "status": "needs_reauth",
                    "connected": False,
                    "credentialId": f"hub-calendar:{acct}:reauth",
                    "generation": 1,
                    "accountSubject": email or owner_id,
                    "accountEmail": email,
                    "grantedScopes": [],
                    "connectedAtMs": 0,
                }
            return {"status": "absent", "connected": False}
        if not binding:
            raise HTTPException(403, detail={"code": "SCOPE_NOT_GRANTED"})
        scopes = _normalize_calendar_scopes(scope_csv.replace(",", " ").split())
        # Keep old clients' opaque 16-hex format. An identical email and scopes on a
        # replacement grant must invalidate prior reviews and cached Pod tokens.
        digest = hashlib.sha256(json.dumps([binding, email, scopes]).encode()).hexdigest()[:16]
        base = {
            "status": "connected",
            "connected": True,
            "credentialId": f"hub-calendar:{acct}:{digest}",
            "generation": 1,
            "accountSubject": email or owner_id,
            "accountEmail": email,
            "grantedScopes": scopes,
            "connectedAtMs": 1,
        }
        if payload.action == "grant":
            return base
        lifetime = BearerLifetime()
        try:
            if payload.level == "read_calendar_list":
                token = await svc.calendar_list_access_token(
                    user_id=owner_id,
                    account_id=acct,
                    force_refresh=payload.force_refresh,
                    lifetime=lifetime,
                )
            else:
                token = await svc.access_token(
                    user_id=owner_id,
                    service="calendar",
                    access_level="manage" if payload.level == "manage" else "read",
                    account_id=acct,
                    force_refresh=payload.force_refresh,
                    lifetime=lifetime,
                )
            current = await svc.read_grant_binding(
                user_id=owner_id,
                service="calendar",
                account_id=acct,
                expected_calendar_email=email.casefold(),
            )
            if current != binding:
                raise HTTPException(409, detail={"code": "calendar_connection_changed"})
            ttl = lifetime.remaining_seconds(datetime.now(UTC))
            if ttl <= 0:
                raise HTTPException(503, detail={"code": "GOOGLE_POD_TOKEN_UNAVAILABLE"})
        except HTTPException:
            raise
        except GoogleGrantRejected:
            raise HTTPException(401, detail={"code": "google_reauthorization_required"}) from None
        except GoogleConnectionError as exc:
            raise HTTPException(
                status_code=exc.status_code,
                detail={"code": exc.reason_code or "GOOGLE_CONNECTION_ERROR"},
            ) from None
        except Exception as exc:  # noqa: BLE001 - never leak secrets/PII or uncaught 500
            logger.warning(
                "google.pod_access_token.calendar_token_failed level=%s error=%s",
                payload.level,
                type(exc).__name__,
            )
            raise HTTPException(
                status_code=503, detail={"code": "GOOGLE_POD_TOKEN_UNAVAILABLE"}
            ) from None
        return {**base, "accessToken": token, "expiresInS": min(900, ttl)}

    if payload.service == "gmail":
        from hushh_mcp.services.gmail_receipts_service import (  # noqa: PLC0415
            GmailApiError,
            get_gmail_receipts_service,
        )

        gsvc = None
        grow = None
        if acct == "default":
            gsvc = get_gmail_receipts_service()
            grow = await asyncio.to_thread(gsvc._fetch_connection_row, user_id=owner_id)
            gstatus_initial = str((grow or {}).get("status") or "").strip()
            has_legacy_gmail = bool(
                grow
                and not grow.get("revoked")
                and gstatus_initial in {"connected", "needs_reauth"}
            )
            if not has_legacy_gmail:
                svc = get_google_connection_service()
                cal_status = await svc.calendar_accounts_status(
                    user_id=owner_id, include_pictures=False
                )
                fallback_reauth_acct: str | None = None
                for item in cal_status.get("accounts", []):
                    if not isinstance(item, dict) or item.get("account_id") == "default":
                        continue
                    if not item.get("gmail_read_enabled"):
                        continue
                    candidate_acct = str(item.get("account_id") or "").strip()
                    if not candidate_acct:
                        continue
                    if item.get("connected"):
                        acct = candidate_acct
                        break
                    if (
                        fallback_reauth_acct is None
                        and str(item.get("status") or "") == "needs_reauth"
                    ):
                        fallback_reauth_acct = candidate_acct
                else:
                    if fallback_reauth_acct:
                        acct = fallback_reauth_acct

        if acct != "default":
            svc = get_google_connection_service()
            try:
                st = await svc.status(user_id=owner_id, service="gmail", account_id=acct)
            except GoogleConnectionError as exc:
                raise HTTPException(
                    status_code=exc.status_code,
                    detail={"code": exc.reason_code or "GOOGLE_CONNECTION_ERROR"},
                ) from None
            if not st.get("connected"):
                raw_status = str(st.get("status") or "disconnected")
                if raw_status == "needs_reauth":
                    return {
                        "status": "needs_reauth",
                        "connected": False,
                        "credentialId": f"hub-gmail:{acct}:reauth",
                        "generation": 1,
                        "accountSubject": str(st.get("google_email") or acct),
                        "accountEmail": str(st.get("google_email") or ""),
                        "grantedScopes": [],
                        "connectedAtMs": 0,
                    }
                return {"status": "absent", "connected": False}
            if payload.level == "manage":
                raise HTTPException(status_code=403, detail={"code": "SCOPE_NOT_GRANTED"})
            scopes = sorted(
                {s for s in str(st.get("scope_csv") or "").split() if s}
                | {"https://www.googleapis.com/auth/gmail.readonly"}
            )
            email = str(st.get("google_email") or "")
            digest = hashlib.sha256(f"{acct}|{email}|{' '.join(scopes)}".encode()).hexdigest()[:16]
            base = {
                "status": "connected",
                "connected": True,
                "credentialId": f"hub-gmail:{acct}:{digest}",
                "generation": 1,
                "accountSubject": email or acct,
                "accountEmail": email,
                "grantedScopes": scopes,
                "connectedAtMs": 1,
            }
            if payload.action == "grant":
                return base
            try:
                token = await svc.access_token(
                    user_id=owner_id,
                    service="gmail",
                    access_level="read",
                    account_id=acct,
                    force_refresh=payload.force_refresh,
                )
            except GoogleConnectionError as exc:
                raise HTTPException(
                    status_code=exc.status_code,
                    detail={"code": exc.reason_code or "GOOGLE_CONNECTION_ERROR"},
                ) from None
            return {**base, "accessToken": token, "expiresInS": 900}

        if gsvc is None:
            gsvc = get_gmail_receipts_service()
            grow = await asyncio.to_thread(gsvc._fetch_connection_row, user_id=owner_id)
        if not grow:
            return {"status": "absent", "connected": False}
        gstatus = str(grow.get("status") or "").strip()
        if grow.get("revoked") or gstatus != "connected":
            if gstatus == "needs_reauth":
                return {
                    "status": "needs_reauth",
                    "connected": False,
                    "credentialId": f"hub-gmail:{grow.get('google_sub') or owner_id}",
                    "generation": 1,
                    "accountSubject": str(grow.get("google_sub") or owner_id),
                    "accountEmail": str(grow.get("google_email") or ""),
                    "grantedScopes": [],
                    "connectedAtMs": 0,
                }
            return {"status": "absent", "connected": False}
        scopes_set = {s for s in str(grow.get("scope_csv") or "").split() if s}
        if not scopes_set or "https://www.googleapis.com/auth/gmail.modify" in scopes_set:
            scopes_set.add("https://www.googleapis.com/auth/gmail.readonly")
        scopes = sorted(scopes_set)
        sub = str(grow.get("google_sub") or grow.get("google_email") or owner_id)
        email = str(grow.get("google_email") or "")
        digest = hashlib.sha256(f"{sub}|{' '.join(scopes)}".encode()).hexdigest()[:16]
        base = {
            "status": "connected",
            "connected": True,
            "credentialId": f"hub-gmail:{digest}",
            "generation": 1,
            "accountSubject": sub,
            "accountEmail": email,
            "grantedScopes": scopes,
            "connectedAtMs": 1,
        }
        if payload.action == "grant":
            return base
        if (
            payload.level == "manage"
            and "https://www.googleapis.com/auth/gmail.modify" not in scopes_set
        ):
            raise HTTPException(status_code=403, detail={"code": "SCOPE_NOT_GRANTED"})
        try:
            token, _ = await gsvc._ensure_access_token(
                user_id=owner_id, force_refresh=payload.force_refresh
            )
        except GmailApiError as exc:
            raise HTTPException(
                status_code=exc.status_code, detail={"code": exc.code or "GMAIL_ERROR"}
            ) from None
        return {**base, "accessToken": token, "expiresInS": 900}

    from hushh_mcp.services.external_connector_google_oauth import DriveOAuthError
    from hushh_mcp.services.external_connector_oauth_service import (
        get_external_connector_oauth_service,
    )

    dsvc = get_external_connector_oauth_service().drive()
    level = payload.level if payload.action == "access_token" else None
    try:
        # Observe without refresh first. Selected files never authorize this account-wide door.
        drow, dcred = await dsvc.current_credential(user_id=owner_id, refresh=False)
        scopes = _drive_grant_scopes(dcred, level=level)
        generation, subject = drow.get("connection_generation"), dcred.get("subject")
        if (
            drow.get("status") != "connected"
            or type(generation) is not int
            or generation < 1
            or not isinstance(subject, str)
            or not subject.strip()
        ):
            raise HTTPException(403, detail={"code": "SCOPE_NOT_GRANTED"})
        if level and drow["credential_expires_at"] <= datetime.now(UTC) + timedelta(seconds=90):
            drow, dcred = await dsvc.current_credential(
                user_id=owner_id, required_profile="live", refresh=True
            )
            if (
                drow.get("status") != "connected"
                or drow.get("connection_generation") != generation
                or dcred.get("subject") != subject
                or _drive_grant_scopes(dcred, level=level) != scopes
            ):
                raise HTTPException(409, detail={"code": "connection_changed"})
    except DriveOAuthError as derr:
        if str(derr) in {"reconnect_required", "token_expired"}:
            if payload.action == "sign_in_check":
                return {"status": "absent"}
            return {"status": "absent", "connected": False}
        raise HTTPException(status_code=derr.status_code, detail={"code": str(derr)}) from None
    if payload.action == "sign_in_check":
        from hushh_mcp.services.pod_connector_connect import google_login_constraints

        drive_constraints: dict[str, Any] = google_login_constraints(
            principal.hushh_id, "drive", hashlib.sha256(subject.encode()).hexdigest(), scopes
        )
        # A Picker-only grant proves the account but grants no account-wide level.
        if dcred.get("profile", "selected") == "selected":
            drive_constraints["status"] = "selected"
        return drive_constraints
    email = str(dcred.get("email") or "")
    base = {
        "status": "connected",
        "connected": True,
        "credentialId": f"hub-drive:{generation}",
        "generation": generation,
        "accountSubject": subject,
        "accountEmail": email,
        "grantedScopes": scopes,
        "connectedAtMs": 1,
    }
    if payload.action == "grant":
        return base
    drive_token = dcred.get("accessToken")
    ttl = int((drow["credential_expires_at"] - datetime.now(UTC)).total_seconds())
    if not isinstance(drive_token, str) or not drive_token.strip() or ttl <= 0:
        raise HTTPException(403, detail={"code": "SCOPE_NOT_GRANTED"})
    return {**base, "accessToken": drive_token, "expiresInS": min(900, ttl)}
