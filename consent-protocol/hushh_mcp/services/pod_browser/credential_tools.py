"""Native ADK credential hands: semantic target selection stays with the agent."""

from __future__ import annotations

from uuid import uuid4

from google.adk.tools import FunctionTool
from google.adk.tools.tool_context import ToolContext

from .contracts import BrowserRefused
from .credential_contracts import CredentialTarget, CredentialTargets, CredentialUseRequest


def _scale_virtual_point(x: int, y: int, width: int, height: int) -> CredentialTarget:
    if type(x) is not int or type(y) is not int or not 0 <= x <= 999 or not 0 <= y <= 999:
        raise ValueError("Virtual coordinate out of bounds")
    return CredentialTarget(
        x=max(0, min(int(x / 1000 * width), width - 1)),
        y=max(0, min(int(y / 1000 * height), height - 1)),
    )


def credential_tools(
    control,
    processing,
    *,
    normalize_virtual_coordinates: bool = False,
) -> list:
    port = control.credentials
    if port is None:
        return []
    try:
        port.require_available()
    except BrowserRefused:
        return []

    async def saved_website_logins(origin: str) -> dict:
        """List opaque saved-login handles for one task-approved exact origin.

        Never infer an account choice when multiple handles are returned. For
        multiple handles or an empty catalog, call use_saved_website_login with
        handle="owner_selection" and explicit screen targets to let the owner
        choose an unlocked vault-only login. Unsaved/passkey/CAPTCHA uses manual
        takeover, never a password/code in ordinary tool arguments.
        """
        await control.require_model_observation()
        await processing.require()
        try:
            rows = await port.catalog(origin)
        except BrowserRefused as exc:
            if exc.code.startswith("BROWSER_CREDENTIAL_"):
                return {"logins": [], "code": exc.code, "manual_sign_in_required": True}
            raise
        return {"logins": [{"handle": row.handle, "origin": row.origin} for row in rows]}

    async def use_saved_website_login(
        handle: str,
        origin: str,
        username_x: int,
        username_y: int,
        password_x: int,
        password_y: int,
        submit_x: int,
        submit_y: int,
        tool_context: ToolContext,
        otp_x: int | None = None,
        otp_y: int | None = None,
    ) -> dict:
        """Use an opaque login on explicitly selected current-screen targets.

        Select the username input, masked password input and sign-in submit
        control yourself using the same screen coordinate space as click. This
        hand never guesses DOM controls, selects an account, bypasses
        MFA/CAPTCHA/passkeys or authorizes unrelated effects.
        This hand declares website authentication only. Never use it to confirm
        a payment, recipient, purchase, account deletion or another website write.
        Passwords/codes never enter these arguments. Website transmission keeps
        its independent existing exact approval. A submitted result is not proof
        that sign-in succeeded: inspect the fresh safe screen.
        """
        await control.require_model_observation()
        await processing.require()
        if tool_context.tool_confirmation is not None:
            # The SDK resolves the real original call from its own session.
            # Confirmation acknowledges an already settled private lease; it
            # cannot authorize another fill or another call's replay.
            return await port.finish_confirmation(tool_context)
        try:
            width = control.viewport.width
            height = control.viewport.height

            def _point(px: int, py: int) -> CredentialTarget:
                if normalize_virtual_coordinates:
                    return _scale_virtual_point(px, py, width, height)
                return CredentialTarget(x=px, y=py)

            request = CredentialUseRequest(
                operation_id="credential_" + uuid4().hex,
                handle=handle,
                origin=origin,
                control_epoch=control.control_epoch,
                targets=CredentialTargets(
                    username=_point(username_x, username_y),
                    password=_point(password_x, password_y),
                    submit=_point(submit_x, submit_y),
                    otp=_point(otp_x, otp_y) if otp_x is not None and otp_y is not None else None,
                ),
            )
        except ValueError:
            return {"state": "refused", "code": "BROWSER_CREDENTIAL_TARGET_REFUSED"}
        try:
            return await port.use(request)
        except BrowserRefused as exc:
            if (
                exc.code
                in {
                    "BROWSER_CREDENTIAL_OWNER_REQUIRED",
                    "BROWSER_CREDENTIAL_VAULT_REQUIRED",
                }
                or port.owner_pending
            ):
                port.request_confirmation(tool_context)
                return {"state": "needs_owner", "origin": origin}
            if exc.code.startswith("BROWSER_CREDENTIAL_") and not control.outcome_uncertain:
                return {"state": "refused", "code": exc.code, "origin": origin}
            raise

    return [FunctionTool(saved_website_logins), FunctionTool(use_saved_website_login)]
