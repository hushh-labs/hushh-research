"""Desktop app sign-in through the person's own browser. Flagged off by default.

The browser page approves a PKCE challenge the desktop app made; the app then
exchanges the one-time code for a Firebase custom token. While
``DESKTOP_SIGN_IN_ENABLED`` is off both routes answer 404.
"""

from __future__ import annotations

import logging

from fastapi import APIRouter, Depends, Header, HTTPException, Request, Response
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, ConfigDict, Field

from api.middleware import require_firebase_auth
from api.middlewares.rate_limit import limiter
from api.routes.account import _browser_claims_owner, _browser_enrollment_claims
from api.routes.email_auth import CredentialRoute
from api.routes.workos import _NO_STORE, _client_key, _global_key
from api.utils.firebase_admin import get_firebase_auth_app
from api.utils.firebase_auth import current_auth_lane
from hushh_mcp.runtime_settings import desktop_sign_in_enabled
from hushh_mcp.services.account_generation_service import AccountGenerationService
from hushh_mcp.services.desktop_sign_in_service import (
    DESKTOP_SESSION_CLAIM,
    DesktopApproval,
    DesktopSignInService,
)

logger = logging.getLogger(__name__)

_LIMIT = "20/minute"
_GLOBAL_LIMIT = "600/minute"
_MESSAGES = {
    "DESKTOP_SIGN_IN_ORGANIZATION_REFUSED": "Sign in with your organization in the desktop app.",
    "DESKTOP_SIGN_IN_EXPIRED": "This sign-in expired. Start again from the desktop app.",
    "DESKTOP_SIGN_IN_UNAVAILABLE": "Desktop sign-in is temporarily unavailable. Try again shortly.",
}


def _require_enabled() -> None:
    if not desktop_sign_in_enabled():
        raise HTTPException(status_code=404, detail="Not Found")


router = APIRouter(
    prefix="/api/auth/desktop",
    tags=["desktop-sign-in"],
    route_class=CredentialRoute,
    dependencies=[Depends(_require_enabled)],
)


class ApproveRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    code_challenge: str = Field(pattern=r"^[A-Za-z0-9_-]{43}$")


class ExchangeRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    code: str = Field(pattern=r"^dsc_[A-Za-z0-9_-]{43}$")
    code_verifier: str = Field(pattern=r"^[A-Za-z0-9_-]{43,128}$")


def _http(status_code: int, code: str) -> HTTPException:
    return HTTPException(
        status_code=status_code,
        detail={"code": code, "message": _MESSAGES[code]},
        headers=_NO_STORE,
    )


@router.post("/approve")
@limiter.limit(_LIMIT, key_func=_client_key)
@limiter.limit(_GLOBAL_LIMIT, key_func=_global_key)
async def approve_desktop_sign_in(
    request: Request,
    body: ApproveRequest,
    response: Response,
    firebase_uid: str = Depends(require_firebase_auth),
    authorization: str | None = Header(None, alias="Authorization"),
):
    """Approve one desktop sign-in for the account signed in to this browser."""
    response.headers.update(_NO_STORE)
    claims = await _browser_enrollment_claims(authorization, approves_device=True)
    if claims.get("auth_provider") == "workos":
        # The desktop token could not carry the membership claims that let an
        # organization end this session.
        raise _http(403, "DESKTOP_SIGN_IN_ORGANIZATION_REFUSED")
    if await _browser_claims_owner(claims) != firebase_uid:
        raise HTTPException(status_code=401, detail="Invalid Firebase ID token")
    code, expires_at = await run_in_threadpool(
        DesktopSignInService().approve,
        user_id=firebase_uid,
        code_challenge=body.code_challenge,
    )
    return {"code": code, "expires_at": expires_at}


def _mint(approval: DesktopApproval) -> str | None:
    """Mint for the approving account, unless it was signed out or disabled since."""
    from firebase_admin import auth as firebase_auth

    app = get_firebase_auth_app()
    if app is None:
        raise RuntimeError("firebase_admin_unavailable")
    identity_uid, binding = AccountGenerationService.custom_session_binding(
        approval.user_id, lane=current_auth_lane()
    )
    user = firebase_auth.get_user(identity_uid, app=app)
    # Firebase records revocation in whole seconds.
    approved_second = approval.approved_at // 1000 * 1000
    if user.disabled or (user.tokens_valid_after_timestamp or 0) >= approved_second:
        return None
    token = firebase_auth.create_custom_token(
        identity_uid, {**binding, DESKTOP_SESSION_CLAIM: True}, app=app
    )
    return token.decode("utf-8") if isinstance(token, bytes) else str(token)


@router.post("/exchange")
@limiter.limit(_LIMIT, key_func=_client_key)
@limiter.limit(_GLOBAL_LIMIT, key_func=_global_key)
async def exchange_desktop_sign_in(request: Request, body: ExchangeRequest, response: Response):
    """Consume a one-time code and mint the desktop app's Firebase custom token."""
    response.headers.update(_NO_STORE)
    approval = await run_in_threadpool(
        DesktopSignInService().exchange, code=body.code, code_verifier=body.code_verifier
    )
    if approval is None:
        raise _http(400, "DESKTOP_SIGN_IN_EXPIRED")
    try:
        token = await run_in_threadpool(_mint, approval)
    except Exception:
        logger.exception("desktop_sign_in.custom_token_failed")
        raise _http(503, "DESKTOP_SIGN_IN_UNAVAILABLE") from None
    if token is None:
        raise _http(400, "DESKTOP_SIGN_IN_EXPIRED")
    return {"custom_token": token}
