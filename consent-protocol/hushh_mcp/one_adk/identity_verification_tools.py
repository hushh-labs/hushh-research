"""Owner-only KYC status from the signed pod-to-hub read boundary."""

import asyncio

from google.adk.tools.tool_context import ToolContext

from hushh_mcp.adk_bridge.dispatch import bound_specialist_runtime
from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
from hushh_mcp.one_adk.identity_verification_contract import failure_details
from hushh_mcp.one_adk.request_secrets import held_request_secret
from hushh_mcp.one_adk.state_keys import STATE_USER_ID
from hushh_mcp.services.pod_hub_client import get_pod_hub_client
from hushh_mcp.services.pod_owner_cloud import pod_owner_user_id, private_pod_runtime
from hushh_mcp.services.pod_session_authority import LOCAL_TOKEN_PREFIX

_STATUSES = frozenset({"not_started", "requires_input", "processing", "verified", "canceled"})


async def read_identity_verification(tool_context: ToolContext) -> dict[str, str | bool | None]:
    """Check KYC only when the owner asks. Load identity-verification for guidance.

    Ask before guiding an eligible retry. Only the owner may open KYC and continue
    to Stripe. Never launch verification or request documents in chat.
    """
    state = tool_context.state
    owner = state.get(STATE_USER_ID)
    runtime = bound_specialist_runtime()
    token = held_request_secret(state.get("hussh:consent_token"))
    if (
        state.get(STATE_EXECUTION_SURFACE) != "typed_chat"
        or not isinstance(owner, str)
        or not owner.strip()
        or owner.startswith("anonymous:")
        or getattr(tool_context, "user_id", None) != owner
        or runtime is None
        or runtime.session_owner_id != owner
        or runtime.owner_user_id != owner
        or runtime.admit_owner is None
        or not token.startswith(LOCAL_TOKEN_PREFIX)
    ):
        return {"status": "blocked"}

    try:
        if not private_pod_runtime() or pod_owner_user_id() != owner:
            return {"status": "blocked"}
        await runtime.admit_owner(owner, token)
        response = await asyncio.to_thread(
            get_pod_hub_client().get, "/api/one/identity-verification/status"
        )
        await runtime.require_access()
        if response.status_code != 200:
            return {"status": "unavailable"}
        body = response.json()
        if (
            not isinstance(body, dict)
            or body.keys() != {"status", "failure_code"}
            or body["status"] not in _STATUSES
        ):
            return {"status": "unavailable"}
        status = body["status"]
        code = body["failure_code"]
        if code is not None and (not isinstance(code, str) or status != "requires_input"):
            return {"status": "unavailable"}
        details = failure_details(status, code)
        if details["failure_code"] != code:
            return {"status": "unavailable"}
        return {"status": status, **details}
    except PermissionError:
        return {"status": "blocked"}
    except Exception:
        # Never let transport details, malformed responses or credentials reach the model.
        return {"status": "unavailable"}
