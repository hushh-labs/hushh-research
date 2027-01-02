"""First-party Chat connector launcher and status posture tool for Agent One.

Routes bank/investment/card (`plaid`), seller payouts (`stripe`), Google
Workspace (`drive`, `gmail`, `calendar`), and private MCP (`custom`) connector
requests directly to an inline interactive Chat card instead of redirecting the
owner away to Profile screens. Never accepts credentials or owner IDs from
model arguments; owner identity is verified strictly from runtime state.
"""

from __future__ import annotations

import math
import secrets
from typing import Any, Literal
from urllib.parse import urlsplit

from google.adk.tools.tool_context import ToolContext

from hushh_mcp.adk_bridge.delegation import validate_first_party_owner_token
from hushh_mcp.one_adk.capability_contract import (
    READ_ONLY_PRIVATE_CAPABILITY,
    REVERSIBLE_PRIVATE_SAVE_CAPABILITY,
    ConfirmationPolicy,
    ExternalDispatchClass,
    PrivacyScope,
    ReversibleUntil,
    ToolCapability,
    tool_capability,
)
from hushh_mcp.one_adk.drive_offer import note_card_shown
from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
from hushh_mcp.one_adk.follow_up_suggestions import ends_turn_on_connect_card
from hushh_mcp.one_adk.pod_connector_tools import pod_tool_owner
from hushh_mcp.one_adk.request_secrets import resolve_request_secret
from hushh_mcp.one_adk.state_keys import STATE_PENDING_DIRECTIVE
from hushh_mcp.one_adk.workspace_mcp_tools import WORKSPACE_CHAT_ADMISSION_STATE
from hushh_mcp.runtime_settings import (
    one_calendar_enabled,
    one_location_enabled,
    one_mail_enabled,
    pod_mode,
)

ConnectorProvider = Literal[
    "plaid",
    "stripe",
    "stripe_paying",
    "drive",
    "gmail",
    "calendar",
    "contacts",
    "location",
    "custom",
]
ConnectorPurpose = Literal[
    "default",
    "paying",
    "payouts",
]
ConnectorOperation = Literal[
    "connect",
    "add_account",
    "refresh",
    "status",
    "sync_now",
    "disconnect",
    "remove_account",
]

_VALID_PROVIDERS: frozenset[str] = frozenset(
    {
        "plaid",
        "stripe",
        "stripe_paying",
        "drive",
        "gmail",
        "calendar",
        "contacts",
        "location",
        "custom",
    }
)
_VALID_PURPOSES: frozenset[str] = frozenset({"default", "paying", "payouts"})
_VALID_OPERATIONS: frozenset[str] = frozenset(
    {"connect", "add_account", "refresh", "status", "sync_now", "disconnect", "remove_account"}
)
_PROVIDER_LABELS: dict[str, str] = {
    "plaid": "Plaid",
    "stripe": "Stripe",
    "stripe_paying": "Stripe Paying",
    "drive": "Google Drive",
    "gmail": "Gmail",
    "calendar": "Google Calendar",
    "contacts": "Google Contacts",
    "location": "Device Location",
    "custom": "Custom connector",
}
# The card's own button is what happens next, so nothing is left for One to say.
_CARD_ASKS_THE_OWNER = frozenset(
    {"connect_required", "reconnect_required", "permission_required", "needs_location_permission"}
)
_VALID_BILLING_CYCLES: frozenset[str] = frozenset({"one_time", "monthly", "quarterly", "annual"})


def _screen_state(tool_context: ToolContext) -> dict[str, Any]:
    state = getattr(tool_context, "state", None)
    voice_ctx = state.get("hussh:voice_context") if state is not None else None
    screen_state = voice_ctx.get("screen_state") if isinstance(voice_ctx, dict) else None
    return screen_state if isinstance(screen_state, dict) else {}


async def _admit_connector_owner(tool_context: ToolContext, provider: str) -> str | None:
    if pod_mode():
        resolved_pod_owner = await pod_tool_owner(tool_context, provider)
        if resolved_pod_owner:
            return resolved_pod_owner
        if provider in {"plaid", "stripe", "stripe_paying", "custom", "location", "contacts"}:
            from hushh_mcp.one_adk.request_secrets import _PREFIX as REQUEST_SECRET_PREFIX
            from hushh_mcp.services.pod_owner_cloud import pod_owner_user_id
            from hushh_mcp.services.pod_session_authority import LOCAL_TOKEN_PREFIX

            state = getattr(tool_context, "state", None)
            if state is None or state.get(STATE_EXECUTION_SURFACE) != "typed_chat":
                return None
            owner = str(state.get("hussh:user_id") or "").strip()
            expected = pod_owner_user_id()
            if not owner or getattr(tool_context, "user_id", None) != owner:
                return None
            if expected and owner != expected:
                return None
            reference = str(state.get("hussh:consent_token") or "")
            if not reference.startswith(REQUEST_SECRET_PREFIX):
                return None
            try:
                token = str(resolve_request_secret(reference) or "")
            except Exception:  # noqa: BLE001
                return None
            return owner if token.startswith(LOCAL_TOKEN_PREFIX) else None
        return None
    state = getattr(tool_context, "state", None)
    if (
        state is None
        or state.get(WORKSPACE_CHAT_ADMISSION_STATE) is not True
        or state.get(STATE_EXECUTION_SURFACE) != "typed_chat"
    ):
        return None
    owner = str(state.get("hussh:user_id") or "").strip()
    if (
        not owner
        or owner.startswith("anonymous:")
        or getattr(tool_context, "user_id", None) != owner
    ):
        return None
    token = resolve_request_secret(state.get("hussh:consent_token"))
    return owner if await validate_first_party_owner_token(owner, token) else None


async def _stripe_posture(owner: str, screen_state: dict[str, Any]) -> dict[str, bool]:
    raw_connected = screen_state.get("stripe_connected")
    payouts_enabled = screen_state.get("stripe_payouts_enabled") is True
    details_submitted = screen_state.get("stripe_details_submitted") is True
    connected = raw_connected is True or payouts_enabled or details_submitted

    if not pod_mode():
        try:
            from hushh_mcp.services.pkm_payout_service import PkmPayoutService

            status = await PkmPayoutService().account_status(user_id=owner, force_refresh=False)
            account = status.get("account") if isinstance(status, dict) else None
            if isinstance(account, dict):
                payouts_enabled = bool(account.get("payoutsEnabled"))
                details_submitted = bool(account.get("detailsSubmitted"))
                connected = True
        except Exception:  # noqa: BLE001 - DB/Stripe may be unconfigured on Hub/tests
            pass

    return {
        "connected": connected,
        "payouts_enabled": payouts_enabled,
        "details_submitted": details_submitted,
    }


async def _stripe_paying_posture(owner: str, screen_state: dict[str, Any]) -> dict[str, Any]:
    """Inspect non-secret Stripe paying method posture; never routes to Seller Payouts."""
    brand = (
        str(screen_state.get("stripe_paying_brand") or "").strip().lower() or None
        if isinstance(screen_state.get("stripe_paying_brand"), str)
        else None
    )
    last4 = (
        str(screen_state.get("stripe_paying_last4") or "").strip()[-4:] or None
        if isinstance(screen_state.get("stripe_paying_last4"), str)
        else None
    )
    raw_exp_month = screen_state.get("stripe_paying_exp_month")
    exp_month = (
        int(raw_exp_month)
        if isinstance(raw_exp_month, int) and not isinstance(raw_exp_month, bool)
        else None
    )
    raw_exp_year = screen_state.get("stripe_paying_exp_year")
    exp_year = (
        int(raw_exp_year)
        if isinstance(raw_exp_year, int) and not isinstance(raw_exp_year, bool)
        else None
    )
    payment_method_id = (
        str(screen_state.get("stripe_paying_payment_method_id") or "").strip() or None
        if isinstance(screen_state.get("stripe_paying_payment_method_id"), str)
        else None
    )
    connected = bool(screen_state.get("stripe_paying_connected") is True or payment_method_id)

    if not pod_mode():
        try:
            from hushh_mcp.services.scope_commerce import ScopeCommerceService
            from hushh_mcp.services.scope_commerce.provider_service import (
                ScopeCommerceProviderService,
            )

            summary = await ScopeCommerceProviderService(
                ScopeCommerceService()
            ).list_payment_methods(user_id=owner)
            if isinstance(summary, dict) and summary.get("connected") is True:
                connected = True
                brand = summary.get("brand") or brand
                last4 = summary.get("last4") or last4
                exp_month = summary.get("exp_month") or exp_month
                exp_year = summary.get("exp_year") or exp_year
                payment_method_id = summary.get("payment_method_id") or payment_method_id
        except Exception:  # noqa: BLE001 - DB/Stripe may be unconfigured on Hub/tests
            pass

    return {
        "connected": connected,
        "brand": brand,
        "last4": last4,
        "exp_month": exp_month,
        "exp_year": exp_year,
        "payment_method_id": payment_method_id,
    }


def _plaid_posture(screen_state: dict[str, Any]) -> tuple[bool, int, list[dict[str, Any]]]:
    raw_count = screen_state.get("plaid_institution_count")
    institution_count = (
        int(raw_count)
        if isinstance(raw_count, int) and not isinstance(raw_count, bool) and raw_count >= 0
        else 0
    )
    raw_institutions = screen_state.get("plaid_institutions")
    roster: list[dict[str, Any]] = []
    if isinstance(raw_institutions, list):
        for idx, item in enumerate(raw_institutions[:20]):
            if isinstance(item, dict):
                label = (
                    item.get("name")
                    or item.get("institution_name")
                    or item.get("email")
                    or f"Institution {idx + 1}"
                )
                roster.append(
                    {
                        "email": str(label)[:80],
                        "status": str(item.get("status") or "connected"),
                        "primary": idx == 0,
                    }
                )
            elif isinstance(item, str) and item.strip():
                roster.append(
                    {"email": item.strip()[:80], "status": "connected", "primary": idx == 0}
                )
    if roster and institution_count == 0:
        institution_count = len(roster)
    elif institution_count > 0 and not roster:
        for idx in range(min(institution_count, 20)):
            roster.append(
                {
                    "email": f"Linked institution {idx + 1}",
                    "status": "connected",
                    "primary": idx == 0,
                }
            )
    connected = bool(screen_state.get("plaid_connected") is True or institution_count > 0)
    return connected, institution_count, roster


def _finalize_connector_operation(
    *,
    result: dict[str, Any],
    provider: str,
    operation: str,
    account_id: str,
    reason: str,
    tool_context: ToolContext,
) -> dict[str, Any]:
    if operation not in {"sync_now", "disconnect", "remove_account"}:
        return result

    label = _PROVIDER_LABELS.get(provider, provider.title())
    status = str(result.get("status") or "").strip().lower()
    saved = result.get("saved")
    is_connected = bool(
        result.get("connected") is True
        or status in {"ok", "api_available", "connected", "manage_available"}
        or (provider == "custom" and isinstance(saved, list) and bool(saved))
    )
    clean_account = " ".join(str(account_id or "").split()).strip()[:120]
    clean_reason = " ".join(str(reason or "").split()).strip()[:240]
    state = getattr(tool_context, "state", None)

    if operation == "sync_now":
        if not is_connected:
            return {
                **result,
                "provider": provider,
                "operation": "sync_now",
                "connected": False,
                "sync_triggered": False,
            }
        directive = {
            "kind": "action",
            "payload": {
                "actionId": "connector.sync_now",
                "type": "connector.sync_now",
                "provider": provider,
                "accountId": clean_account,
                "reversible": True,
            },
        }
        if state is not None:
            state[f"{STATE_PENDING_DIRECTIVE}:connector_sync"] = directive
        return {
            **result,
            "status": "sync_triggered",
            "provider": provider,
            "operation": "sync_now",
            "connected": True,
            "sync_triggered": True,
            "reversible": True,
            **({"account_id": clean_account} if clean_account else {}),
            "directive": directive,
            "message": f"Triggered a fresh sync for {label}.",
        }

    # Confirmation-gated disconnect / remove_account: never silently disconnect.
    if not is_connected:
        return {
            **result,
            "status": "not_connected",
            "provider": provider,
            "operation": operation,
            "connected": False,
            "disconnected": False,
            "message": f"{label} is not currently connected.",
        }
    proposal_id = f"conn_{operation}_{secrets.token_hex(10)}"
    confirm_label = (
        f"Remove {label} account" if operation == "remove_account" else f"Disconnect {label}"
    )
    directive = {
        "kind": "action",
        "payload": {
            "actionId": f"connector.{operation}",
            "type": (
                "connector.remove_account_confirm"
                if operation == "remove_account"
                else "connector.disconnect_confirm"
            ),
            "proposalId": proposal_id,
            "provider": provider,
            "operation": operation,
            "accountId": clean_account,
            "reason": clean_reason,
            "confirmLabel": confirm_label,
        },
    }
    if state is not None:
        state[f"{STATE_PENDING_DIRECTIVE}:connector_disconnect"] = directive
    return {
        **result,
        "status": "confirmation_required",
        "type": "connector.disconnect_proposal",
        "proposal_id": proposal_id,
        "provider": provider,
        "operation": operation,
        "connected": True,
        "disconnected": False,
        **({"account_id": clean_account} if clean_account else {}),
        "reason": clean_reason,
        "confirm_label": confirm_label,
        "directive": directive,
        "message": f"Confirm in the card to {confirm_label.lower()}. Nothing changes until you confirm.",
    }


_CALENDAR_ACCESS = {"manage": "read_and_change", "read": "read_only"}


def _calendar_access_message(accounts: list[dict[str, Any]]) -> str:
    """Say what the live grants allow, so One never reports edit access as read-only."""
    editable = [item["email"] for item in accounts if item["access"] == "read_and_change"]
    if not editable:
        return (
            "Google Calendar is linked for reading. One can't create, move or cancel events "
            "until you allow Calendar scheduling."
        )
    changes = "create, move or cancel them after you confirm"
    if len(editable) == len(accounts):
        return f"Google Calendar is linked. One can read events and {changes}."
    return (
        f"Google Calendar is linked. One can read events and {changes} in "
        f"{', '.join(editable)}. Other linked accounts don't allow changes right now."
    )


_CONNECTOR_CONNECT_CAPABILITY = ToolCapability(
    external_dispatch_class=ExternalDispatchClass.EXTERNAL,
    reversible_until=ReversibleUntil.BEFORE_DISPATCH,
    default_privacy_scope=PrivacyScope.PRIVATE,
    required_clarifications=(),
    confirmation_policy=ConfirmationPolicy.EXPLICIT_USER_TAP_ONLY,
)
_CONNECTOR_DISCONNECT_CAPABILITY = ToolCapability(
    external_dispatch_class=ExternalDispatchClass.NONE,
    reversible_until=ReversibleUntil.BEFORE_DISPATCH,
    default_privacy_scope=PrivacyScope.PRIVATE,
    required_clarifications=(),
    confirmation_policy=ConfirmationPolicy.EXPLICIT_USER_TAP_ONLY,
)


@tool_capability(
    external_dispatch_class=ExternalDispatchClass.EXTERNAL,
    reversible_until=ReversibleUntil.BEFORE_DISPATCH,
    default_privacy_scope=PrivacyScope.PRIVATE,
    required_clarifications=("provider",),
    confirmation_policy=ConfirmationPolicy.ASKS_BEFORE_ACTING,
    action_overrides={
        "status": READ_ONLY_PRIVATE_CAPABILITY,
        "sync_now": REVERSIBLE_PRIVATE_SAVE_CAPABILITY,
        "connect": _CONNECTOR_CONNECT_CAPABILITY,
        "add_account": _CONNECTOR_CONNECT_CAPABILITY,
        "refresh": _CONNECTOR_CONNECT_CAPABILITY,
        "disconnect": _CONNECTOR_DISCONNECT_CAPABILITY,
        "remove_account": _CONNECTOR_DISCONNECT_CAPABILITY,
    },
)
async def manage_connector(
    provider: ConnectorProvider,
    tool_context: ToolContext,
    operation: ConnectorOperation = "connect",
    account_id: str = "",
    reason: str = "",
    purpose: ConnectorPurpose = "default",
) -> dict[str, Any]:
    """Open inline setup or inspect status (connect, add_account, refresh, status).
    sync_now starts reversible sync. disconnect/remove_account stage review only.
    For connected Plaid data use sync_plaid_connector or read_plaid_mirror.
    Paying bills/cards/Link: stripe_paying or stripe with purpose="paying".
    Seller payouts: stripe with purpose="payouts" or "default".
    Supports drive, gmail, calendar, contacts, location and plaid. Use custom
    only on explicit request. Check other apps with inspect_private_connectors.
    """
    normalized_provider = str(provider or "").strip().lower()
    normalized_op = str(operation or "connect").strip().lower()
    normalized_purpose = str(purpose or "default").strip().lower()
    if normalized_purpose not in _VALID_PURPOSES:
        normalized_purpose = "default"
    if normalized_provider == "stripe" and normalized_purpose == "paying":
        normalized_provider = "stripe_paying"
    if normalized_provider not in _VALID_PROVIDERS:
        return {
            "status": "blocked",
            "reason": "unsupported_connector",
            "message": "That connector is not available in Chat setup.",
        }
    if normalized_op not in _VALID_OPERATIONS:
        normalized_op = "connect"

    if (
        (normalized_provider == "gmail" and not one_mail_enabled())
        or (normalized_provider == "calendar" and not one_calendar_enabled())
        or (normalized_provider == "location" and not one_location_enabled())
    ):
        label = _PROVIDER_LABELS.get(normalized_provider, normalized_provider)
        return {
            "status": "unavailable",
            "reason": "connector_disabled",
            "provider": normalized_provider,
            "operation": normalized_op,
            "message": f"{label} is currently disabled in this environment.",
        }

    owner = await _admit_connector_owner(tool_context, normalized_provider)
    if owner is None:
        return {
            "status": "blocked",
            "reason": "owner_required",
            "message": "Connector setup is available only to the signed-in owner in Chat.",
        }

    screen_state = _screen_state(tool_context)

    def _finish(payload: dict[str, Any]) -> dict[str, Any]:
        asks_owner = (
            normalized_op in {"connect", "add_account"}
            and payload.get("connected") is not True
            and payload.get("status") in _CARD_ASKS_THE_OWNER
        )
        # A model may ask again after a silent first call. Keep both posture
        # checks, but only offer the same action once in this invocation.
        # Only provider, operation and status enums enter temporary state.
        state = getattr(tool_context, "state", None)
        if state is not None and state.get(STATE_EXECUTION_SURFACE) == "typed_chat":
            key = f"temp:one_connector_offer:{normalized_provider}"
            if asks_owner and not account_id and not payload.get("accounts"):
                offer = f"{normalized_op}:{payload['status']}"
                if state.get(key) == offer:
                    payload = {**payload, "card_already_shown": True}
                state[key] = offer
            elif state.get(key):
                state[key] = None
        if asks_owner:
            if normalized_provider == "drive":
                note_card_shown(tool_context, connecting=normalized_op == "connect")
            if ends_turn_on_connect_card(tool_context):
                # The card carries the button, and One has already said what it is for.
                tool_context.actions.skip_summarization = True
        return _finalize_connector_operation(
            result=payload,
            provider=normalized_provider,
            operation=normalized_op,
            account_id=account_id,
            reason=reason,
            tool_context=tool_context,
        )

    if normalized_provider == "plaid":
        connected, institution_count, plaid_roster = _plaid_posture(screen_state)
        status = "manage_available" if connected else "connect_required"
        message = (
            f"Plaid is connected ({institution_count} institution(s)). "
            "Use the card here to refresh live balances or add another institution."
            if connected
            else "Plaid Link is ready in the card here to connect your bank, card, investment, or loan account."
        )
        return _finish(
            {
                "status": status,
                "provider": "plaid",
                "operation": normalized_op,
                "connected": connected,
                "institution_count": institution_count,
                **({"accounts": plaid_roster} if plaid_roster else {}),
                "message": message,
            }
        )

    if normalized_provider == "stripe_paying":
        posture = await _stripe_paying_posture(owner, screen_state)
        status = "manage_available" if posture["connected"] else "connect_required"
        brand_label = (
            f"{str(posture['brand']).title()} ending in {posture['last4']}"
            if posture["brand"] and posture["last4"]
            else (str(posture["brand"]).title() if posture["brand"] else "Saved payment method")
        )
        accounts = (
            [{"label": brand_label, "status": "connected", "primary": True}]
            if posture["connected"]
            else []
        )
        message = (
            f"Stripe Paying is connected ({brand_label}) for preparing bill and subscription payments. "
            "Nothing is charged before you tap confirm."
            if posture["connected"]
            else (
                "Stripe Paying is ready in the card here to connect a payment method for bills and "
                "subscriptions. Nothing is charged before you tap confirm."
            )
        )
        return _finish(
            {
                "status": status,
                "provider": "stripe_paying",
                "purpose": "paying",
                "operation": normalized_op,
                "connected": posture["connected"],
                "charged": False,
                "brand": posture["brand"],
                "last4": posture["last4"],
                "exp_month": posture["exp_month"],
                "exp_year": posture["exp_year"],
                "payment_method_id": posture["payment_method_id"],
                **({"accounts": accounts} if accounts else {}),
                "message": message,
            }
        )

    if normalized_provider == "stripe":
        posture = await _stripe_posture(owner, screen_state)
        status = "manage_available" if posture["connected"] else "connect_required"
        message = (
            "Stripe payouts are linked. Use the card here to review status or open Express setup."
            if posture["connected"]
            else "Stripe Connect is ready in the card here to set up payouts."
        )
        return _finish(
            {
                "status": status,
                "provider": "stripe",
                "purpose": "payouts",
                "operation": normalized_op,
                "connected": posture["connected"],
                "payouts_enabled": posture["payouts_enabled"],
                "details_submitted": posture["details_submitted"],
                "message": message,
            }
        )

    if normalized_provider == "location":
        from hushh_mcp.one_adk.turn_location import STATE_TURN_LOCATION, _turn_location

        state = getattr(tool_context, "state", None)
        raw_turn_loc = state.get(STATE_TURN_LOCATION) if state is not None else None
        turn_loc = raw_turn_loc if isinstance(raw_turn_loc, dict) else _turn_location(tool_context)
        loc_status = (
            str(turn_loc.get("status") or "").strip().lower()
            if isinstance(turn_loc, dict)
            else "not_provided"
        )
        connected = loc_status in {"ok", "granted", "available"}
        return _finish(
            {
                "status": "manage_available" if connected else "needs_location_permission",
                "provider": "location",
                "operation": normalized_op,
                "connected": connected,
                "permission": "granted" if connected else (loc_status or "not_provided"),
                "message": (
                    "Device location is enabled for this session."
                    if connected
                    else "Enable device location in the card here so One can answer local or live-location requests."
                ),
            }
        )

    if normalized_provider == "contacts":
        from hushh_mcp.one_adk.pod_connector_tools import owner_cloud_agent

        if not owner_cloud_agent():
            return _finish(
                {
                    "status": "owner_cloud_required",
                    "connection": "owner_cloud_required",
                    "connected": False,
                    "provider": "contacts",
                    "operation": normalized_op,
                    "message": (
                        "Google Contacts runs exclusively inside Deploy to Your Own Cloud pods "
                        "so directory records remain inside your cloud project."
                    ),
                }
            )
        import asyncio

        from hushh_mcp.services import pod_connector_credentials as credentials

        try:
            await credentials.ensure_loaded()
            contact_creds = await asyncio.to_thread(
                credentials.connector_account_credentials, "contacts"
            )
            contact_statuses = [
                (c, credentials.effective_credential_status(c)) for c in contact_creds
            ]
            cred, cred_status = next(
                ((c, st) for c, st in contact_statuses if st == credentials.STATUS_CONNECTED),
                contact_statuses[0] if contact_statuses else (None, credentials.STATUS_ABSENT),
            )
        except credentials.ConnectorCredentialsUnavailable:
            return {
                "status": "unavailable",
                "reason": "credential_store_unavailable",
                "provider": "contacts",
                "operation": normalized_op,
                "message": "Could not inspect Google Contacts connection status right now.",
            }
        contacts_roster = [
            {
                "email": str(
                    getattr(item, "account_email", None)
                    or getattr(item, "account_id", None)
                    or f"Contacts account {idx + 1}"
                )[:80],
                "status": str(item_status),
                "primary": not bool(getattr(item, "account_id", "")),
            }
            for idx, (item, item_status) in enumerate(contact_statuses)
        ]
        connected = bool(cred is not None and cred_status == credentials.STATUS_CONNECTED)
        needs_reauth = bool(
            not connected
            and any(st == credentials.STATUS_NEEDS_REAUTH for _, st in contact_statuses)
        )
        return _finish(
            {
                "status": (
                    "manage_available"
                    if connected
                    else ("reconnect_required" if needs_reauth else "connect_required")
                ),
                "connection": "connected"
                if connected
                else ("needs_reauth" if needs_reauth else "disconnected"),
                "connected": connected,
                "provider": "contacts",
                "operation": normalized_op,
                **({"accounts": contacts_roster} if contacts_roster else {}),
                "message": (
                    "Google Contacts is connected and ready."
                    if connected
                    else (
                        "Google Contacts needs reconnection. Use the card here to refresh access."
                        if needs_reauth
                        else "Connect Google Contacts in the card here to look up directory recipients."
                    )
                ),
            }
        )

    if normalized_provider in {"drive", "gmail", "calendar"}:
        from hushh_mcp.one_adk.pod_connector_tools import owner_cloud_agent
        from hushh_mcp.services.pod_owner_cloud import hosted_ace_runtime, private_pod_runtime

        label = {
            "drive": "Google Drive",
            "gmail": "Gmail",
            "calendar": "Google Calendar",
        }[normalized_provider]
        if private_pod_runtime() and not (owner_cloud_agent() or hosted_ace_runtime()):
            return {
                "status": "unavailable",
                "reason": "hosted_pod_unavailable",
                "provider": normalized_provider,
                "operation": normalized_op,
                "message": (
                    f"{label} is not available in this workspace mode. "
                    f"Switch to your private agent workspace to check or connect {label}."
                ),
            }
        if pod_mode() and (owner_cloud_agent() or hosted_ace_runtime()):
            import asyncio

            from hushh_mcp.services import pod_connector_credentials as credentials

            try:
                await credentials.ensure_loaded()
                provider_creds = await asyncio.to_thread(
                    credentials.connector_account_credentials,
                    normalized_provider,
                    include_hub_bridge=True,
                )
            except credentials.ConnectorCredentialsUnavailable:
                return {
                    "status": "unavailable",
                    "reason": "credential_store_unavailable",
                    "provider": normalized_provider,
                    "operation": normalized_op,
                    "message": f"Could not inspect {label} connection status right now.",
                }
            # Status, permissions and the displayed roster must describe the same lookup.
            provider_statuses = [
                (cred, credentials.effective_credential_status(cred)) for cred in provider_creds
            ]
            accounts_roster = [
                {
                    "email": (cred.account_email or f"{label} account {index}")[:80],
                    "status": eff_status,
                    "primary": not cred.account_id,
                    # The same grant the app's Calendar card shows.
                    **(
                        {
                            "access": _CALENDAR_ACCESS.get(
                                credentials.connector_permissions(cred)["accessLevel"], "none"
                            )
                        }
                        if normalized_provider == "calendar"
                        else {}
                    ),
                }
                for index, (cred, eff_status) in enumerate(provider_statuses, start=1)
            ]
            connected = any(
                eff_status == credentials.STATUS_CONNECTED for _, eff_status in provider_statuses
            )
            needs_reauth = any(
                eff_status == credentials.STATUS_NEEDS_REAUTH for _, eff_status in provider_statuses
            )
            if connected:
                readable = any(
                    credentials.connector_permissions(cred)["capabilities"]["read"]
                    for cred in provider_creds
                )
                if readable:
                    status = "manage_available"
                    message = (
                        _calendar_access_message(accounts_roster)
                        if normalized_provider == "calendar"
                        else f"{label} has a linked account that One can read. "
                        "Permission to make changes is checked when you ask for one."
                    )
                else:
                    status = "permission_required"
                    message = f"{label} is linked. Review reading permission before continuing."
            elif needs_reauth:
                status = "reconnect_required"
                message = f"{label} needs reconnection. Use the card here to refresh access."
            else:
                status = "connect_required"
                message = f"{label} is not connected yet. Use the card here to link your account."
            return _finish(
                {
                    "status": status,
                    "connection": "connected"
                    if connected
                    else ("needs_reauth" if needs_reauth else "disconnected"),
                    "connected": connected,
                    "provider": normalized_provider,
                    "operation": normalized_op,
                    **({"accounts": accounts_roster} if accounts_roster else {}),
                    "message": message,
                }
            )
        from hushh_mcp.one_adk.workspace_mcp_tools import discover_workspace_tools

        result = await discover_workspace_tools(normalized_provider, tool_context)  # type: ignore[arg-type]
        return _finish({**result, "provider": normalized_provider, "operation": normalized_op})

    from hushh_mcp.one_adk.registered_mcp_toolset import inspect_private_connectors

    result = await inspect_private_connectors("custom", tool_context)
    return _finish({**result, "provider": "custom", "operation": normalized_op})


def _safe_https_bill_url(raw: str) -> str | None:
    candidate = str(raw or "").strip()
    if not candidate:
        return None
    if len(candidate) > 512 or any(ch.isspace() for ch in candidate):
        return None
    parsed = urlsplit(candidate)
    if parsed.scheme != "https" or not parsed.netloc:
        return None
    return candidate


async def prepare_bill_payment(
    merchant: str,
    amount: float,
    tool_context: ToolContext,
    currency: str = "USD",
    due_date: str = "",
    billing_cycle: str = "one_time",
    bill_url: str = "",
) -> dict[str, Any]:
    """Prepare a bill or subscription payment review without ever charging the owner.

    Validates merchant, amount, currency, due date, billing cycle, and optional HTTPS bill URL,
    checks saved Stripe paying method posture (never Seller Payouts), and returns a structured
    `confirmation_required` summary (`charged: False`). Nothing is charged until the owner taps
    confirm or completes the final button inside a paused Private Browser checkout.
    """
    owner = await _admit_connector_owner(tool_context, "stripe_paying")
    if owner is None:
        return {
            "status": "blocked",
            "reason": "owner_required",
            "charged": False,
            "message": "Bill payment preparation is available only to the signed-in owner in Chat.",
        }

    clean_merchant = " ".join(str(merchant or "").split()).strip()[:120]
    if not clean_merchant:
        return {
            "status": "invalid_argument",
            "reason": "merchant_required",
            "charged": False,
            "message": "Specify the merchant or biller name before preparing a payment.",
        }

    try:
        numeric_amount = float(amount)
    except (TypeError, ValueError):
        numeric_amount = math.nan
    if not math.isfinite(numeric_amount) or numeric_amount <= 0 or numeric_amount > 100_000:
        return {
            "status": "invalid_argument",
            "reason": "amount_invalid",
            "charged": False,
            "message": "Provide a valid positive payment amount up to $100,000.",
        }
    rounded_amount = round(numeric_amount, 2)

    clean_currency = str(currency or "USD").strip().upper()[:3] or "USD"
    if len(clean_currency) != 3 or not clean_currency.isalpha():
        return {
            "status": "invalid_argument",
            "reason": "currency_invalid",
            "charged": False,
            "message": "Use a 3-letter ISO currency code such as USD.",
        }

    clean_cycle = str(billing_cycle or "one_time").strip().lower()
    if clean_cycle not in _VALID_BILLING_CYCLES:
        clean_cycle = "one_time"

    clean_due_date = " ".join(str(due_date or "").split()).strip()[:40]
    clean_bill_url: str | None = None
    if str(bill_url or "").strip():
        clean_bill_url = _safe_https_bill_url(bill_url)
        if clean_bill_url is None:
            return {
                "status": "invalid_argument",
                "reason": "bill_url_invalid",
                "charged": False,
                "message": "Bill payment links must be valid https:// URLs.",
            }

    screen_state = _screen_state(tool_context)
    posture = await _stripe_paying_posture(owner, screen_state)
    proposal_id = f"billpay_{secrets.token_hex(10)}"

    if posture["connected"]:
        brand_text = (
            f"{str(posture['brand']).title()} ending in {posture['last4']}"
            if posture["brand"] and posture["last4"]
            else "your connected Stripe payment method"
        )
        next_step = (
            "Tap Confirm payment in the card to approve this payment, or open the biller checkout "
            "in Private Browser paused strictly before the final payment button. Nothing is charged "
            "before you tap confirm."
            if clean_bill_url
            else (
                "Tap Confirm payment in the card to approve this payment with "
                f"{brand_text}. Nothing is charged before you tap confirm."
            )
        )
        next_step_kind = "owner_confirm_tap"
    else:
        next_step = (
            "Connect a Stripe paying method first (no charge during setup), or open the biller "
            "checkout in Private Browser paused strictly before the final payment button."
        )
        next_step_kind = "connect_stripe_paying_or_private_browser"

    directive = {
        "kind": "action",
        "payload": {
            "actionId": "payment.prepare_bill",
            "type": "bill_payment.prepared",
            "proposalId": proposal_id,
            "merchant": clean_merchant,
            "amount": rounded_amount,
            "currency": clean_currency,
            "dueDate": clean_due_date,
            "billingCycle": clean_cycle,
            "charged": False,
            **({"billUrl": clean_bill_url} if clean_bill_url else {}),
        },
    }
    state = getattr(tool_context, "state", None)
    if state is not None:
        state[f"{STATE_PENDING_DIRECTIVE}:bill_payment"] = directive

    return {
        "status": "confirmation_required",
        "type": "bill_payment.prepared",
        "proposal_id": proposal_id,
        "charged": False,
        "merchant": clean_merchant,
        "amount": rounded_amount,
        "currency": clean_currency,
        "due_date": clean_due_date,
        "billing_cycle": clean_cycle,
        **({"bill_url": clean_bill_url} if clean_bill_url else {}),
        "paying_method": posture,
        "next_step": next_step,
        "next_step_kind": next_step_kind,
        "directive": directive,
        "message": (
            f"Prepared payment for {clean_merchant} ({clean_currency} {rounded_amount:,.2f})"
            + (f", due {clean_due_date}" if clean_due_date else "")
            + ". Nothing has been charged. "
            + next_step
        ),
    }


__all__ = [
    "ConnectorOperation",
    "ConnectorProvider",
    "ConnectorPurpose",
    "manage_connector",
    "prepare_bill_payment",
]
