"""Canonical AG-UI transport for the private agent's text experience."""

from __future__ import annotations

import functools
import hashlib
import json
import logging
import re
import uuid
from typing import Any, cast

from ag_ui.core import RunAgentInput, Tool
from ag_ui_adk import ADKAgent, add_adk_fastapi_endpoint
from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import JSONResponse
from google.adk.apps import App, ResumabilityConfig
from google.adk.sessions import InMemorySessionService
from pydantic import BaseModel, Field, model_validator
from starlette.concurrency import run_in_threadpool

from api.middleware import require_firebase_auth, require_vault_owner_token
from api.middlewares.chat_key import CHAT_KEY_REQUIRED_DETAIL, log_chat_key_refusal
from api.middlewares.rate_limit import admit_chat_turn
from api.routes.one.agent_context import sanitize_agent_context
from api.routes.one.command_proposals import require_pod_process
from api.utils.firebase_auth import verify_firebase_bearer
from hushh_mcp.hushh_adk.product_activity import product_activity_plugins
from hushh_mcp.one_adk.account_context_contract import (
    ACCOUNT_CONTEXT_DESCRIPTION,
    ACCOUNT_CONTEXT_PARAMETERS,
    ACCOUNT_CONTEXT_TOOL,
    STATE_ACCOUNT_CONTEXT_ENABLED,
)
from hushh_mcp.one_adk.agent_tree import (
    ONE_APP_NAME,
    STATE_CONSENT_TOKEN,
    STATE_CONVERSATION_ID,
    STATE_DRIVE_SEARCH_SELECTION,
    STATE_GMAIL_INFORMATION_REQUEST_CONTEXT,
    STATE_GMAIL_INFORMATION_REQUEST_WORKFLOW_ID,
    STATE_OWNER_DISPLAY_NAME,
    STATE_PKM_CONTEXT,
    STATE_SCREEN,
    STATE_TIMEZONE,
    STATE_USER_ID,
    STATE_VOICE_CONTEXT,
    build_one_intro_text_agent,
    build_one_text_agent,
)
from hushh_mcp.one_adk.agui_action_tools import action_id_from_tool_name
from hushh_mcp.one_adk.agui_factory import (
    FirstUseAgent,
    _authenticated_capabilities,
    build_authenticated_agui,
)
from hushh_mcp.one_adk.agui_factory import _DurableSessionManager as _DurableSessionManager
from hushh_mcp.one_adk.agui_turn_timing import HEAD_INTRO, TimedADKAgent
from hushh_mcp.one_adk.card_answer import STATE_WAITING_CARD, admit_waiting_card
from hushh_mcp.one_adk.chat_memory import SHARED_CHAT_KEY
from hushh_mcp.one_adk.connector_continuation import (
    STATE_CONNECTOR_CONTINUATION,
    admit_connector_continuation,
)
from hushh_mcp.one_adk.consent_continuation import (
    ConsentContinuationError,
    continued_outcomes,
)
from hushh_mcp.one_adk.conversation_search import (
    ConversationSearchRequest,
    InvalidSearchCursor,
    search_conversations,
)
from hushh_mcp.one_adk.conversation_titles import ensure_conversation_titles
from hushh_mcp.one_adk.email_memory_turn import admit_email_memory
from hushh_mcp.one_adk.encrypted_session_service import EncryptedAdkSessionService
from hushh_mcp.one_adk.external_read_boundary import (
    STATE_EXECUTION_SURFACE,
)
from hushh_mcp.one_adk.feed_attention import (
    FeedAttentionError,
    admit_feed_attention,
)
from hushh_mcp.one_adk.finance_chat_cards import STATE_PORTFOLIO_SWITCH_ENABLED
from hushh_mcp.one_adk.history_descriptors import (
    _event_text as _event_text,
)
from hushh_mcp.one_adk.history_descriptors import (
    _safe_agent_history_metadata as _safe_agent_history_metadata,
)
from hushh_mcp.one_adk.history_descriptors import (
    _safe_discovery_descriptor as _safe_discovery_descriptor,
)
from hushh_mcp.one_adk.history_descriptors import (
    _safe_document_request_descriptor as _safe_document_request_descriptor,
)
from hushh_mcp.one_adk.history_descriptors import (
    _safe_drive_bulk_share_descriptor as _safe_drive_bulk_share_descriptor,
)
from hushh_mcp.one_adk.history_descriptors import (
    _safe_drive_share_descriptor as _safe_drive_share_descriptor,
)
from hushh_mcp.one_adk.history_descriptors import (
    _safe_information_request_descriptor as _safe_information_request_descriptor,
)
from hushh_mcp.one_adk.history_descriptors import (
    _safe_scope_catalog as _safe_scope_catalog,
)
from hushh_mcp.one_adk.history_descriptors import (
    _safe_submitted_information_request_card as _safe_submitted_information_request_card,
)
from hushh_mcp.one_adk.history_descriptors import (
    _safe_submitted_information_request_descriptor as _safe_submitted_information_request_descriptor,
)
from hushh_mcp.one_adk.history_descriptors import (
    _session_category_projection,
)
from hushh_mcp.one_adk.history_descriptors import (
    _session_title as _session_title,
)
from hushh_mcp.one_adk.history_descriptors import (
    _submitted_source_id as _submitted_source_id,
)
from hushh_mcp.one_adk.history_projection import (
    _ACTIVITY_TOOLS as _ACTIVITY_TOOLS,
)
from hushh_mcp.one_adk.history_projection import (
    _bounded_text as _bounded_text,
)
from hushh_mcp.one_adk.history_projection import (
    _call_providers,
    project_conversation_history,
)
from hushh_mcp.one_adk.history_projection import (
    _record as _record,
)
from hushh_mcp.one_adk.history_projection import (
    _safe_turn_activity as _safe_turn_activity,
)
from hushh_mcp.one_adk.history_projection import (
    _safe_workspace_connector_setup_descriptor as _safe_workspace_connector_setup_descriptor,
)
from hushh_mcp.one_adk.information_request_submission import RecordInformationRequestSubmission
from hushh_mcp.one_adk.location_chat_proposal import (
    STATE_LOCATION_CHAT_CONTINUATION,
    STATE_LOCATION_CHAT_CONVERSATION,
    STATE_LOCATION_CHAT_REVIEW,
    STATE_LOCATION_CHAT_TIMED_APPROVAL,
    admit_location_chat_continuation,
    admit_location_chat_review,
)
from hushh_mcp.one_adk.mcp_call_approval import STATE_MCP_APPROVAL, admit_resume_receipt
from hushh_mcp.one_adk.mcp_turn_scope import STATE_MCP_CONFIGURATION, admit_turn_configurations
from hushh_mcp.one_adk.nws_turn_context import STATE_NWS_REPORT, admit_nws_report
from hushh_mcp.one_adk.owner_style import STATE_OWNER_STYLE, OwnerStyleError, admit_owner_style
from hushh_mcp.one_adk.pending_email_draft import (
    STATE_PENDING_EMAIL_DRAFT,
    admit_pending_email_draft,
)
from hushh_mcp.one_adk.plaid_connector_tools import (
    STATE_PLAID_CLIENT_READY,
    STATE_PLAID_POSTURE,
    STATE_PLAID_RESULT,
)
from hushh_mcp.one_adk.plaid_turn_admission import (
    admit_plaid_continuation,
    admit_plaid_posture,
    admit_plaid_tool,
)
from hushh_mcp.one_adk.portfolio_context_contract import (
    PORTFOLIO_CONTEXT_DESCRIPTION,
    PORTFOLIO_CONTEXT_TOOL,
    STATE_PORTFOLIO_CONTEXT_ENABLED,
    portfolio_context_parameters,
    portfolio_context_version,
)
from hushh_mcp.one_adk.prompt_kernel import FIRST_CHAT_QUESTION, STATE_FIRST_CHAT_QUESTION
from hushh_mcp.one_adk.queued_input import QueuedInputError
from hushh_mcp.one_adk.queued_input import registry as queued_input_registry
from hushh_mcp.one_adk.receipt_memory_turn import STATE_RECEIPT_MEMORY
from hushh_mcp.one_adk.receipt_turn_admission import admit_receipt_continuation, admit_receipt_tool
from hushh_mcp.one_adk.request_secrets import (
    consume_request_secret,
    resolve_request_secret,
    store_request_secret,
)
from hushh_mcp.one_adk.turn_completion import (
    newest_turn_answered,
    newest_turn_pending,
    notify_one_reply,
)
from hushh_mcp.one_adk.turn_location import STATE_TURN_LOCATION, admit_turn_location
from hushh_mcp.one_adk.wiki_recall_tools import (
    STATE_WIKI_CLIENT_READY,
    STATE_WIKI_HOT_DIGEST,
    STATE_WIKI_RESULT,
)
from hushh_mcp.one_adk.wiki_turn_admission import (
    admit_wiki_continuation,
    admit_wiki_hot_digest,
    admit_wiki_tool,
)
from hushh_mcp.one_adk.workspace_mcp_tools import WORKSPACE_CHAT_ADMISSION_STATE
from hushh_mcp.runtime_providers import bind_managed_vertex_project
from hushh_mcp.services.action_directive_ledger import ActionDirectiveAuthorityError
from hushh_mcp.services.action_gateway import (
    get_action_gateway_action,
    is_runtime_disabled_action,
    list_action_gateway_actions,
)
from hushh_mcp.services.actor_identity_service import ActorIdentityService
from hushh_mcp.services.chat_key import request_has_chat_key
from hushh_mcp.services.external_mcp_client import ExternalMcpError
from hushh_mcp.services.gmail_personal_information_request_service import (
    PersonalGmailInformationRequestError,
    get_personal_gmail_information_request_service,
)
from hushh_mcp.services.information_request_service import (
    InformationRequestError,
    InformationRequestService,
)
from hushh_mcp.services.owner_placement_guard import (
    HUB_CHAT_GUARD,
    admit_hub_content,
    hub_content_chat_owner,
    hub_content_owner,
    mark_inline_routes,
    require_vault_owner_chat_key,
)
from hushh_mcp.services.person_profile_service import PersonProfileService
from hushh_mcp.services.personal_agent_hosting import get_owner_hosting_mode

logger = logging.getLogger(__name__)


def admit_client_tools(tools: list[Any]) -> list[Any]:
    """Client-provided tools are frontend execution requests, never new authority.

    Every tool must already exist in the generated Action Gateway. One whose action
    a runtime switch hides here (careers, CRM) is dropped, so the model is never
    offered it and the turn still runs: every screen sends the global segments.
    """
    admitted: list[Any] = []
    switched_off = 0
    for tool in tools:
        try:
            if admit_receipt_tool(tool):
                admitted.append(tool)
                continue
        except ValueError:
            raise HTTPException(
                status_code=400, detail="Receipt tool contract is invalid."
            ) from None
        try:
            if admit_wiki_tool(tool):
                admitted.append(tool)
                continue
        except ValueError:
            raise HTTPException(status_code=400, detail="Wiki tool contract is invalid.") from None
        try:
            if admit_plaid_tool(tool):
                admitted.append(tool)
                continue
        except ValueError:
            raise HTTPException(status_code=400, detail="Plaid tool contract is invalid.") from None
        action_id = action_id_from_tool_name(tool.name)
        if action_id and get_action_gateway_action(action_id) is not None:
            admitted.append(tool)
        elif is_runtime_disabled_action(action_id):
            switched_off += 1
        else:
            raise HTTPException(
                status_code=400, detail="Agent tool is not in the generated action contract."
            )
    if switched_off:
        logger.info("chat_tool_switched_off count=%d", switched_off)
    return admitted


router = APIRouter(tags=["Agent One"])


_pending_identity_refreshes: set[str] = set()


async def _background_refresh_owner_identity(user_id: str) -> None:
    try:
        from hushh_mcp.services.gmail_receipts_service import get_gmail_receipts_service

        await get_gmail_receipts_service().refresh_owner_identity_profile(user_id=user_id)
    except Exception:  # noqa: BLE001 - best-effort background repair
        return
    finally:
        _pending_identity_refreshes.discard(user_id)


async def _owner_display_name_for_turn(user_id: str) -> str:
    """Return bounded account metadata without blocking chat turn startup."""
    import asyncio

    try:
        identity = (await ActorIdentityService().get_many([user_id])).get(user_id) or {}
        try:
            return str(
                ActorIdentityService.validate_display_name(str(identity.get("display_name") or ""))
            )
        except ValueError:
            # Schedule profile enrichment off the critical path so a chat turn
            # never blocks synchronously on an external Google Gmail API call.
            if (
                user_id
                and len(_pending_identity_refreshes) < 64
                and user_id not in _pending_identity_refreshes
            ):
                _pending_identity_refreshes.add(user_id)
                asyncio.create_task(_background_refresh_owner_identity(user_id))
            return ""
    except Exception:  # noqa: BLE001 - identity metadata is a best-effort nicety
        return ""


def _user_id(input_data: RunAgentInput) -> str:
    state = input_data.state if isinstance(input_data.state, dict) else {}
    value = str(state.get(STATE_USER_ID) or "").strip()
    if not value:
        raise ValueError("Authenticated Agent One user is missing.")
    return value


async def _admit_drive_search_selection(
    selection: object,
    *,
    request: Request,
    authorization: str | None,
    consent_header: str | None,
    owner_id: str,
    content_authorized: bool = False,
    share_authorized: bool = False,
) -> str:
    """Bound the untrusted pointer; the tool verifies owner and live Drive later."""
    if selection is None:
        return ""
    if (
        not owner_id
        or not isinstance(selection, dict)
        or set(selection) != {"jobId", "position"}
        or not isinstance(selection.get("jobId"), str)
        or type(selection.get("position")) is not int
        or not 1 <= selection["position"] <= 10000
    ):
        raise HTTPException(status_code=400, detail="Selected Drive result is invalid.")
    try:
        job_id = str(uuid.UUID(selection["jobId"]))
    except ValueError:
        raise HTTPException(status_code=400, detail="Selected Drive result is invalid.") from None

    async def require_current() -> None:
        try:
            current = await require_vault_owner_token(
                request=request,
                authorization=authorization,
                hushh_consent=consent_header,
            )
        except HTTPException:
            raise PermissionError("owner session changed") from None
        if str(current.get("user_id") or "") != owner_id:
            raise PermissionError("owner session changed")

    try:
        await require_current()
    except PermissionError:
        raise HTTPException(
            status_code=403, detail="Unlock One to use this Drive result."
        ) from None
    # Only the opaque lookup pointer crosses into the turn. One may pause on a
    # reviewed action for ten minutes, so cleanup is scheduled just after it.
    return store_request_secret(
        json.dumps(
            {
                "jobId": job_id,
                "position": selection["position"],
                "contentAllowed": content_authorized is True,
                "shareAllowed": share_authorized is True,
            }
        ),
        ttl_seconds=660,
    )


def _current_user_text(input_data: RunAgentInput) -> str:
    messages = input_data.messages
    last = messages[-1] if messages else None
    if getattr(last, "role", None) != "user":
        return ""
    text = getattr(last, "content", None)
    if isinstance(text, list):
        # A turn with a pasted attachment: only the typed text parts are the
        # person's request. The attachment is content, never an instruction.
        text = "\n".join(
            value
            for item in text
            if getattr(item, "type", None) == "text"
            and isinstance((value := getattr(item, "text", None)), str)
        )
    if not isinstance(text, str) or len(text) > 2048:
        return ""
    return text


def _selected_content_authorized(input_data: RunAgentInput) -> bool:
    """Admit selected-file reading when the authenticated owner sent a message with the chip."""
    return bool(_current_user_text(input_data).strip())


def _selected_share_authorized(input_data: RunAgentInput) -> bool:
    """Admit staging a reviewable share card when the authenticated owner sent a message with the chip."""
    return bool(_current_user_text(input_data).strip())


async def _resolve_turn_credentials(
    request: Request,
) -> tuple[str | None, str | None, dict[str, Any] | None, str]:
    """Resolve the existing chat credentials and refuse mixed owners."""
    authorization = request.headers.get("authorization")
    consent_header = request.headers.get("x-hushh-consent")
    token: dict[str, Any] | None = None
    authorization_token = re.sub(r"^Bearer\s+", "", (authorization or "").strip(), flags=re.I)
    authorization_is_consent = authorization_token.startswith("HCT:")
    if consent_header is not None:
        token = await require_vault_owner_token(
            request=request, authorization=None, hushh_consent=consent_header
        )
    if authorization_is_consent:
        bearer_token = await require_vault_owner_token(
            request=request,
            authorization=authorization,
            hushh_consent=None,
        )
        if token is not None and bearer_token["user_id"] != token["user_id"]:
            raise HTTPException(status_code=403, detail="Credential owner mismatch")
        token = bearer_token
    firebase_uid = ""
    if authorization and not authorization_is_consent:
        firebase_uid = await run_in_threadpool(verify_firebase_bearer, authorization)
        if token is not None and firebase_uid != token["user_id"]:
            raise HTTPException(status_code=403, detail="Credential owner mismatch")
    return authorization, consent_header, token, firebase_uid


async def _extract_state(request: Request, input_data: RunAgentInput) -> dict[str, Any]:
    from time import time

    turn_started_at = time()
    if any(message.role == "system" for message in input_data.messages):
        raise HTTPException(400, detail={"code": "AGENT_SYSTEM_MESSAGE_REFUSED"})
    from hushh_mcp.one_adk.receipt_client_tools import (
        STATE_RECEIPT_RESULT,
    )

    authorization, consent_header, token, firebase_uid = await _resolve_turn_credentials(request)
    owner_id = (token or {}).get("user_id") or firebase_uid  # Firebase-only is still an owner.
    await admit_hub_content(owner_id, "agent_chat", resolve_mode=get_owner_hosting_mode)
    forwarded = input_data.forwarded_props if isinstance(input_data.forwarded_props, dict) else {}
    if (
        forwarded.get("runtimeCredential")
        or input_data.context
        or (not token and forwarded.get("pkmContext"))
    ):
        raise HTTPException(status_code=400, detail="Private context requires the private agent")
    waiting_card = admit_waiting_card(forwarded)
    screen_payload = forwarded.get("screenContext")
    screen_context = sanitize_agent_context(
        screen_payload if isinstance(screen_payload, dict) else {}
    )

    input_data.tools = admit_client_tools(input_data.tools)

    # Discard arbitrary client state before the middleware merges the trusted
    # projection. Sensitive values are represented only by expiring references.
    input_data.state = {}
    anonymous_seed = (
        f"{request.client.host if request.client else ''}|{request.headers.get('user-agent', '')}"
    )
    user_id = str((token or {}).get("user_id") or firebase_uid).strip()
    if token and user_id:
        # Durable history is sealed with the owner's chat key. Refuse before any
        # stream starts rather than failing mid-turn or reading without it.
        if not request_has_chat_key(user_id):
            log_chat_key_refusal(request, "CHAT_KEY_REQUIRED", owner_id=user_id)
            raise HTTPException(
                status_code=403,
                detail={"message": CHAT_KEY_REQUIRED_DETAIL, "code": "CHAT_KEY_REQUIRED"},
            )
        if input_data.thread_id and await _shared_sessions().is_legacy_session(
            app_name=ONE_APP_NAME, user_id=user_id, session_id=input_data.thread_id
        ):
            raise HTTPException(
                status_code=409,
                detail={
                    "message": "This conversation is no longer available. Start a new chat.",
                    "code": "CHAT_CONVERSATION_RETIRED",
                },
            )
    if user_id:
        await admit_chat_turn(user_id, input_data.thread_id or "")
    account_contract = forwarded.pop("accountContextContract", None)
    account_enabled = bool(
        token and user_id and type(account_contract) is int and account_contract == 1
    )
    if account_enabled:
        input_data.tools.append(
            Tool(
                name=ACCOUNT_CONTEXT_TOOL,
                description=ACCOUNT_CONTEXT_DESCRIPTION,
                parameters=ACCOUNT_CONTEXT_PARAMETERS,
            )
        )
    requested_portfolio_version = portfolio_context_version(forwarded)
    portfolio_switch_contract = forwarded.pop("portfolioSwitchContract", None)
    portfolio_version = requested_portfolio_version if token and user_id else 0
    if portfolio_version:
        input_data.tools.append(
            Tool(
                name=PORTFOLIO_CONTEXT_TOOL,
                description=PORTFOLIO_CONTEXT_DESCRIPTION,
                parameters=portfolio_context_parameters(portfolio_version),
            )
        )
    drive_search_selection = await _admit_drive_search_selection(
        forwarded.get("driveSearchSelection"),
        request=request,
        authorization=authorization,
        consent_header=consent_header,
        owner_id=user_id if token else "",
        content_authorized=_selected_content_authorized(input_data),
        share_authorized=_selected_share_authorized(input_data),
    )
    forwarded.pop("driveSearchSelection", None)
    try:
        mcp_approval = admit_resume_receipt(
            forwarded, owner_id=user_id if token else "", conversation_id=input_data.thread_id
        )
    except ActionDirectiveAuthorityError:
        raise HTTPException(
            status_code=403,
            detail="Connector confirmation is unavailable. Unlock and review again.",
        ) from None
    session_user_id = (
        user_id or f"anonymous:{hashlib.sha256(anonymous_seed.encode()).hexdigest()[:24]}"
    )
    workflow_id = str(forwarded.get("gmailInformationRequestWorkflowId") or "").strip()
    if workflow_id and (len(workflow_id) > 128 or not re.fullmatch(r"[A-Za-z0-9-]+", workflow_id)):
        raise HTTPException(status_code=400, detail="Selected Gmail request is invalid.")
    gmail_information_request_context = ""
    if workflow_id:
        if not token or not user_id:
            raise HTTPException(
                status_code=403,
                detail="Unlock your vault before replying to the selected Gmail request.",
            )
        try:
            gmail_information_request_context = (
                await get_personal_gmail_information_request_service().get_chat_reply_context(
                    user_id=user_id,
                    workflow_id=workflow_id,
                )
            )
        except PersonalGmailInformationRequestError as exc:
            logger.info("one.gmail_information_request_context_unavailable code=%s", exc.code)
            raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
        except Exception as exc:  # noqa: BLE001 - do not surface provider details to chat
            logger.warning(
                "one.gmail_information_request_context_failed error=%s", type(exc).__name__
            )
            raise HTTPException(
                status_code=503,
                detail="The selected Gmail request is temporarily unavailable. Please try again.",
            ) from exc
    try:
        mcp_configuration = admit_turn_configurations(
            forwarded, owner_id=user_id if token else "", conversation_id=input_data.thread_id
        )
    except ExternalMcpError:
        raise HTTPException(
            status_code=403, detail="Connector configuration is unavailable. Unlock and try again."
        ) from None
    consent_continuation = await _admit_consent_continuation(
        forwarded, input_data=input_data, owner_id=user_id if token else ""
    )
    feed_attention = await _admit_feed_attention(
        forwarded, input_data=input_data, owner_id=user_id if token else ""
    )
    try:
        receipt_result = await admit_receipt_continuation(
            forwarded,
            owner_id=user_id if token else "",
            conversation_id=input_data.thread_id,
            messages=input_data.messages,
            execution_head=_one_head,
            load_session=lambda: _shared_sessions().get_session(
                app_name=ONE_APP_NAME, user_id=user_id, session_id=input_data.thread_id
            ),
        )
    except (ValueError, KeyError, TypeError):
        raise HTTPException(
            status_code=403, detail="Receipt continuation is unavailable. Ask again."
        ) from None
    try:
        wiki_result = await admit_wiki_continuation(
            forwarded,
            owner_id=user_id if token else "",
            conversation_id=input_data.thread_id,
            messages=input_data.messages,
            execution_head=_one_head,
            load_session=lambda: _shared_sessions().get_session(
                app_name=ONE_APP_NAME, user_id=user_id, session_id=input_data.thread_id
            ),
        )
    except (ValueError, KeyError, TypeError):
        raise HTTPException(
            status_code=403, detail="Wiki continuation is unavailable. Ask again."
        ) from None
    try:
        wiki_hot_digest, wiki_client_ready = admit_wiki_hot_digest(
            forwarded, owner_admitted=bool(token and user_id)
        )
    except ValueError:
        raise HTTPException(
            status_code=413, detail="Personal wiki hot digest exceeds the request budget."
        ) from None
    try:
        plaid_result = await admit_plaid_continuation(
            forwarded,
            owner_id=user_id if token else "",
            conversation_id=input_data.thread_id,
            messages=input_data.messages,
            execution_head=_one_head,
            load_session=lambda: _shared_sessions().get_session(
                app_name=ONE_APP_NAME, user_id=user_id, session_id=input_data.thread_id
            ),
        )
    except (ValueError, KeyError, TypeError):
        raise HTTPException(
            status_code=403, detail="Plaid continuation is unavailable. Ask again."
        ) from None
    try:
        plaid_posture, plaid_client_ready = admit_plaid_posture(
            forwarded, owner_admitted=bool(token and user_id)
        )
    except ValueError:
        raise HTTPException(
            status_code=413, detail="Plaid posture exceeds the request budget."
        ) from None
    # The device sends a coarse position only when the person already granted
    # location; pre-vault turns never keep it.
    turn_location = admit_turn_location(forwarded)
    # The person's unsent draft card, so a follow-up can revise it. Only an
    # unlocked owner turn keeps it; it never becomes conversation state.
    pending_email_draft = admit_pending_email_draft(forwarded)
    # The owner's consented memory for this turn: Soul.md, then the bounded
    # Live Mirror facts packet. Popped before the bridge can copy forwarded
    # props; only an unlocked owner turn stores it (below).
    raw_pkm_context = str(forwarded.pop("pkmContext", None) or "")
    if len(raw_pkm_context) > 128_000:
        raise HTTPException(413, detail="Private memory context exceeds the request budget")
    raw_pkm_memory_end = forwarded.pop("pkmMemoryEnd", None)
    pkm_memory_end = (
        raw_pkm_memory_end
        if type(raw_pkm_memory_end) is int and 0 <= raw_pkm_memory_end <= len(raw_pkm_context)
        else None
    )
    raw_turn_sens = forwarded.pop("pkmPageSensitivity", None)
    turn_page_sensitivity: dict[str, str] | None = None
    if isinstance(raw_turn_sens, dict) and len(raw_turn_sens) <= 64:
        cleaned_sens: dict[str, str] = {}
        for k, v in raw_turn_sens.items():
            if isinstance(k, str) and 1 <= len(k.strip()) <= 64 and v in ("private", "standard"):
                cleaned_sens[k.strip().lower()] = v
        turn_page_sensitivity = cleaned_sens
    try:
        email_memory = admit_email_memory(
            forwarded, user_id=user_id, admitted=bool(token and user_id)
        )
    except ValueError:
        raise HTTPException(status_code=400, detail="Email memory context is invalid.") from None
    # The owner's saved receipt index, decrypted on their device for this turn.
    # Only an unlocked owner turn keeps it; it never becomes conversation state.
    # Old clients may send it; never admit detailed PKM rows into a new turn.
    forwarded.pop("receiptMemory", None)
    # The owner's Settings style choices, sent apart from the memory packet.
    # Closed schema: anything outside it refuses the turn instead of clipping.
    try:
        owner_style = admit_owner_style(forwarded, owner_admitted=bool(token and user_id))
    except OwnerStyleError:
        raise HTTPException(
            status_code=400, detail="Communication preferences are invalid."
        ) from None
    if not (token and user_id):
        consume_request_secret(turn_location)
        turn_location = ""
        consume_request_secret(pending_email_draft)
        pending_email_draft = ""
        consume_request_secret(wiki_hot_digest)
        wiki_hot_digest = ""
        wiki_client_ready = False
        consume_request_secret(plaid_posture)
        plaid_posture = ""
        plaid_client_ready = False
        # Without a vault-owner token the memory packet is dropped, never stored.
        raw_pkm_context = ""
    owner_display_name = await _owner_display_name_for_turn(user_id) if token and user_id else ""
    location_review = admit_location_chat_review(forwarded, owner_admitted=bool(token and user_id))
    return {
        STATE_EXECUTION_SURFACE: "typed_chat",
        SHARED_CHAT_KEY: True,
        STATE_LOCATION_CHAT_REVIEW: location_review,
        STATE_LOCATION_CHAT_CONVERSATION: location_review
        and forwarded.get("locationChatConversation") is True,
        STATE_LOCATION_CHAT_TIMED_APPROVAL: location_review
        and forwarded.get("locationChatConversation") is True
        and forwarded.get("locationChatTimedApproval") is True,
        STATE_LOCATION_CHAT_CONTINUATION: admit_location_chat_continuation(
            forwarded, owner_admitted=bool(token and user_id)
        ),
        "temp:one_calendar_review_contract": type(forwarded.get("calendarReviewContract")) is int
        and forwarded.get("calendarReviewContract") == 1,
        "temp:one_email_review_contract": type(forwarded.get("emailAgentContract")) is int
        and forwarded.get("emailAgentContract") == 1,
        "temp:hussh:turn_started_at": turn_started_at,
        STATE_TURN_LOCATION: turn_location,
        STATE_MCP_CONFIGURATION: mcp_configuration,
        STATE_MCP_APPROVAL: mcp_approval,
        WORKSPACE_CHAT_ADMISSION_STATE: bool(token and user_id),
        STATE_USER_ID: session_user_id,
        STATE_CONSENT_TOKEN: store_request_secret(str(token["token"])) if token else "",
        STATE_CONVERSATION_ID: input_data.thread_id,
        STATE_TIMEZONE: str(forwarded.get("timezone") or "")[:64],
        STATE_DRIVE_SEARCH_SELECTION: drive_search_selection,
        # An untrusted picker handle, checked against owner/thread-bound choices before any
        # read. temp: keeps it unpersisted so an expired one can't redirect a later prompt.
        "temp:hussh:requested_person_selection": str(forwarded.get("personSelectionHandle") or "")[
            :64
        ],
        # Only a draft-contract-2 app fills the card from the result's envelope; older
        # installed apps show the call's own To, Cc and Bcc (mail_instruction.py).
        "temp:hussh:email_draft_envelope": forwarded.get("emailDraftContract") == 2,
        "temp:hussh:email_read_coverage": forwarded.get("emailReadReceiptContract") == 2,
        # Typed chat carries the current screen snapshot in this request. It
        # must not inherit a stale live-voice publication that is still marked
        # as settling; that would suppress the consent confirmation card even
        # while the current browser frame is idle.
        "hussh:typed_chat_context": True,
        "temp:hussh:split_dynamic_context": not bool(
            consent_continuation.get("temp:hussh:consent_continuation")
        ),
        STATE_CONNECTOR_CONTINUATION: admit_connector_continuation(forwarded),
        STATE_SCREEN: str(screen_context.get("screen") or "")[:64],
        STATE_VOICE_CONTEXT: screen_context,
        STATE_PKM_CONTEXT: store_request_secret(raw_pkm_context, preserve_whitespace=True)
        if token
        else "",
        **(
            {"temp:hussh:memory_end": pkm_memory_end}
            if token and pkm_memory_end is not None
            else {}
        ),
        **(
            {"temp:hussh:page_sensitivity": turn_page_sensitivity}
            if token and turn_page_sensitivity is not None
            else {}
        ),
        **email_memory,
        STATE_NWS_REPORT: admit_nws_report(forwarded, owner_admitted=bool(token and user_id)),
        STATE_ACCOUNT_CONTEXT_ENABLED: account_enabled,
        STATE_PORTFOLIO_CONTEXT_ENABLED: portfolio_version,
        STATE_PORTFOLIO_SWITCH_ENABLED: bool(
            token
            and user_id
            and type(portfolio_switch_contract) is int
            and portfolio_switch_contract == 1
        ),
        STATE_OWNER_STYLE: owner_style,
        STATE_OWNER_DISPLAY_NAME: store_request_secret(owner_display_name),
        STATE_GMAIL_INFORMATION_REQUEST_WORKFLOW_ID: workflow_id,
        STATE_GMAIL_INFORMATION_REQUEST_CONTEXT: store_request_secret(
            gmail_information_request_context
        )
        if workflow_id
        else "",
        **consent_continuation,
        **feed_attention,
        STATE_PENDING_EMAIL_DRAFT: pending_email_draft,
        STATE_FIRST_CHAT_QUESTION: bool(
            token
            and user_id
            and isinstance(screen_payload, dict)
            and screen_payload.get("first_chat_question") == FIRST_CHAT_QUESTION
        ),
        STATE_WAITING_CARD: waiting_card if token and user_id else None,
        STATE_RECEIPT_MEMORY: "",
        STATE_RECEIPT_RESULT: receipt_result,
        STATE_WIKI_HOT_DIGEST: wiki_hot_digest,
        STATE_WIKI_CLIENT_READY: wiki_client_ready,
        STATE_WIKI_RESULT: wiki_result,
        STATE_PLAID_POSTURE: plaid_posture,
        STATE_PLAID_CLIENT_READY: plaid_client_ready,
        STATE_PLAID_RESULT: plaid_result,
        **({"hussh:thread_title": "One"} if forwarded.get("mainChat") is True else {}),
    }


async def _admit_feed_attention(
    forwarded: dict[str, Any], *, input_data: RunAgentInput, owner_id: str
) -> dict[str, Any]:
    """Admit the turn a push tap starts about one feed update, or nothing."""
    if forwarded.get("feedAttention") is None:
        return {}
    from hushh_mcp.services.feed_attention_push import get_offered_feed_item

    session = None
    if owner_id and input_data.thread_id:
        session = await _shared_sessions().get_session(
            app_name=ONE_APP_NAME, user_id=owner_id, session_id=input_data.thread_id
        )
    try:
        return await admit_feed_attention(
            forwarded,
            owner_id=owner_id,
            messages=input_data.messages,
            session_state=dict(session.state) if session is not None else None,
            get_item=get_offered_feed_item,
        )
    except FeedAttentionError as exc:
        logger.info("one.feed_attention_refused status=%s", exc.status_code)
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from None


async def _admit_consent_continuation(
    forwarded: dict[str, Any], *, input_data: RunAgentInput, owner_id: str
) -> dict[str, Any]:
    """Admit the follow-up turn that reports an owner's answer, or nothing."""
    if forwarded.get("consentContinuation") is None and forwarded.get("financeShare") is None:
        return {}

    def person_name(person_ref: str) -> str:
        try:
            return str(PersonProfileService().get_public_profile(person_ref)["displayName"])
        except Exception:  # noqa: BLE001 - a missing name must not block the answer
            return ""

    try:
        from hushh_mcp.one_adk.consent_chat_admission import admit_session_continuation
        from hushh_mcp.services.finance_sharing_service import finance_review_authority

        return await admit_session_continuation(
            forwarded,
            input_data=input_data,
            owner_id=owner_id,
            sessions=_shared_sessions(),
            app_name=ONE_APP_NAME,
            get_bundle=InformationRequestService().get,
            person_name=person_name,
            finance_lookup=finance_review_authority,
        )
    except ConsentContinuationError as exc:
        logger.info("one.consent_continuation_refused status=%s", exc.status_code)
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from None
    except InformationRequestError as exc:
        logger.info("one.consent_continuation_refused status=%s", exc.status_code)
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from None


_ONE_CHAT_VERTEX_PROJECT = None  # Chat inherits the managed AI configuration.

_session_service: EncryptedAdkSessionService | None = None


def _shared_sessions() -> EncryptedAdkSessionService:
    """Construct shared storage only when an admitted shared path uses it.

    Pods import this route package for compatibility but inject their own session
    repository in their runtime. The encrypted service still refuses an ambient
    shared constructor in pod mode. Keep the module slot for scoped test adapters.
    """
    global _session_service
    if _session_service is None:
        _session_service = EncryptedAdkSessionService(referral_usage_app_name=ONE_APP_NAME)
    return _session_service


_intro_session_service = InMemorySessionService()


_intro_capabilities = {
    **_authenticated_capabilities,
    "reasoning": {"supported": False, "streaming": False, "encrypted": False},
    "tools": {"supported": False, "parallelCalls": False, "clientProvided": False},
    "state": {"snapshots": True, "deltas": True, "memory": False, "persistentState": False},
    "multiAgent": {"supported": False, "delegation": False, "handoffs": False},
    "humanInTheLoop": {"supported": False, "interrupts": False},
}
# The bridge defaults to 10 concurrent executions per process, across every
# person, and keeps a slot for 600 s when a run leaves a pending tool call. Ten
# people mid-confirmation would lock the route for everyone. These bounds are
# per process, not per person; TimedADKAgent releases slots for runs that end
# in error or disconnect. Measured 2026-09-14 on localhost with the latency
# driver (agent-chat-migration-baseline).
_MAX_CONCURRENT_EXECUTIONS = 64
_EXECUTION_TIMEOUT_SECONDS = 200


# Built on first use, never at import: building a head resolves the managed model,
# and every pod imports this module, with no Google credentials off GCP (byoc-azure.md).
@functools.cache
def _one_head() -> TimedADKAgent:
    agent = build_authenticated_agui(
        build_one_text_agent(
            vertex_project=_ONE_CHAT_VERTEX_PROJECT,
            allow_workspace_tools=True,
            include_thought_summaries=True,
        ),
        _shared_sessions(),
        app_name=ONE_APP_NAME,
        plugins=product_activity_plugins("agent_one"),
        user_id_extractor=_user_id,
    )
    agent.detached_turn_hook = _notify_detached_turn
    return agent


@functools.cache
def _intro_head() -> TimedADKAgent:
    intro_app = App(
        name=f"{ONE_APP_NAME}_intro",
        root_agent=build_one_intro_text_agent(vertex_project=_ONE_CHAT_VERTEX_PROJECT),
        resumability_config=ResumabilityConfig(is_resumable=True),
    )
    return TimedADKAgent.from_app(
        intro_app,
        head=HEAD_INTRO,
        user_id_extractor=_user_id,
        max_concurrent_executions=_MAX_CONCURRENT_EXECUTIONS,
        execution_timeout_seconds=_EXECUTION_TIMEOUT_SECONDS,
        # Anonymous and Firebase-only pre-vault turns intentionally remain
        # ephemeral. Durable history begins only after VAULT_OWNER authority is
        # present, where the encrypted owner-bound store can enforce teardown.
        session_service=_intro_session_service,
        use_in_memory_services=True,
        use_thread_id_as_session_id=True,
        emit_messages_snapshot=True,
        capabilities=_intro_capabilities,
    )


def __getattr__(name: str) -> Any:
    """The former import-time handles, now built on first read (PEP 562)."""
    if name == "_agent":
        return _one_head()
    if name == "_app":
        return _one_head()._app  # Construction is owned by agui_factory.
    if name == "_intro_agent":
        return _intro_head()
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


async def _notify_detached_turn(owner_id: str, conversation_id: str) -> None:
    """A turn finished after its client left: wake the owner's device, once.

    Runs from the turn's own background task, which still holds the chat key it
    received, so the sealed session can be read. The push carries no content.
    """
    session = await _shared_sessions().get_session(
        app_name=ONE_APP_NAME, user_id=owner_id, session_id=conversation_id
    )
    if session is None or not newest_turn_answered(session.events):
        return
    await notify_one_reply(owner_id=owner_id, conversation_id=conversation_id)


async def _resolve_agent(_request: Request, input_data: RunAgentInput) -> ADKAgent:
    state = input_data.state if isinstance(input_data.state, dict) else {}
    reference = state.get(STATE_CONSENT_TOKEN)
    if not reference:
        return _intro_head()
    if (
        not isinstance(reference, str)
        or not reference.startswith("one_secret_ref:")
        or not resolve_request_secret(reference)
    ):
        raise HTTPException(status_code=409, detail={"code": "AGENT_PRIVATE_RUNTIME_REQUIRED"})
    return _one_head()


add_adk_fastapi_endpoint(
    router,
    cast(ADKAgent, FirstUseAgent(_one_head)),
    path="/api/one/agent-chat",
    extract_state_from_request=_extract_state,
    agent_resolver=_resolve_agent,
)
mark_inline_routes(router, "/api/one/agent-chat", "agent_chat")  # _extract_state admits


class RenameConversation(BaseModel):
    title: str | None = Field(default=None, min_length=1, max_length=160)
    category: str | None = Field(default=None, max_length=32)

    @model_validator(mode="after")
    def _require_mutation(self) -> RenameConversation:
        if self.title is None and "category" not in self.model_fields_set:
            raise ValueError("Provide title or category.")
        return self


@router.post("/api/one/agent-chat/history/{conversation_id}/information-requests")
async def record_information_request_submission(
    conversation_id: str,
    payload: RecordInformationRequestSubmission,
    token: dict = Depends(require_vault_owner_chat_key),
    _admitted: dict = Depends(hub_content_chat_owner),  # after token: callers pass it third
):
    """Record one confirmed browser request in the existing encrypted ADK history.

    The caller supplies locators and the one-time request key, never a card body.
    The request ledger and this owner's conversation derive every display field.
    """
    from hushh_mcp.one_adk.information_request_submission import record_submission

    try:
        return await record_submission(
            owner_id=str(token["user_id"]),
            conversation_id=conversation_id,
            payload=payload,
            sessions=_shared_sessions(),
            verify_submission=InformationRequestService().verify_submission_receipt,
            app_name=ONE_APP_NAME,
        )
    except InformationRequestError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc


@router.get("/api/one/agent-chat/migration/sessions")
async def export_migration_sessions(
    user_id: str = Depends(require_firebase_auth),
) -> JSONResponse:
    """Export sealed owner-encrypted Shared chat rows for ACE migration without Hub decryption."""
    from datetime import datetime, timezone

    from hushh_mcp.one_adk.adk_session_repository import PostgresAdkSessionRepository
    from hushh_mcp.services.chat_key import CHAT_CIPHERTEXT_LIKE

    sessions_service = _shared_sessions()
    repo = PostgresAdkSessionRepository(lambda sql, params: sessions_service._execute(sql, params))
    result = await repo.list_sealed_for_migration(
        app=ONE_APP_NAME, user=user_id, chat_marker=CHAT_CIPHERTEXT_LIKE
    )
    exported: list[dict[str, Any]] = []
    for raw in result.data or []:
        row = dict(raw)
        row_user = str(row.get("user_id") or user_id).strip()
        session_id = str(row.get("session_id") or "").strip()
        ciphertext = str(row.get("payload_ciphertext") or "")
        if row_user != user_id or not session_id or not ciphertext:
            continue
        updated_raw = row.get("updated_at")
        if isinstance(updated_raw, datetime):
            if updated_raw.tzinfo is None:
                updated_raw = updated_raw.replace(tzinfo=timezone.utc)
            updated_at = updated_raw.isoformat()
        else:
            updated_at = str(updated_raw or "")
        exported.append(
            {
                "app_name": str(row.get("app_name") or ONE_APP_NAME),
                "user_id": row_user,
                "session_id": session_id,
                "payload_ciphertext": ciphertext,
                "payload_iv": str(row.get("payload_iv") or ""),
                "payload_tag": str(row.get("payload_tag") or ""),
                "payload_algorithm": str(row.get("payload_algorithm") or ""),
                "revision": int(row.get("revision") or 1),
                "updated_at": updated_at,
            }
        )
    return JSONResponse(
        {
            "status": "ready" if exported else "empty",
            "sessions": exported,
            "count": len(exported),
        },
        headers={"Cache-Control": "no-store"},
    )


@router.post("/api/one/agent-chat/search", dependencies=HUB_CHAT_GUARD)
async def search_chat_history(
    input: ConversationSearchRequest,
    request: Request,
    token: dict = Depends(require_vault_owner_chat_key),
):
    owner = str(token["user_id"])

    async def admitted():
        return None  # Existing dependency binds this request to its owner's chat key.

    try:
        result = await search_conversations(
            input,
            owner=owner,
            sessions=_shared_sessions(),
            consent=lambda session: _consent_access_for_history(owner, session.state),
            check_access=admitted,
            disconnected=request.is_disconnected,
        )
    except InvalidSearchCursor:
        raise HTTPException(400, detail="Invalid search continuation") from None
    return JSONResponse(result, headers={"Cache-Control": "no-store"})


@router.get("/api/one/agent-chat/conversations/{user_id}", dependencies=HUB_CHAT_GUARD)
async def list_conversations(
    user_id: str,
    limit: int = Query(default=5, ge=1, le=20),
    token: dict = Depends(require_vault_owner_chat_key),
):
    if str(token["user_id"]) != user_id:
        raise HTTPException(status_code=403, detail="Conversation owner mismatch.")
    response = await _shared_sessions().list_sessions(app_name=ONE_APP_NAME, user_id=user_id)
    sessions = sorted(response.sessions, key=lambda item: item.last_update_time, reverse=True)[
        :limit
    ]
    with bind_managed_vertex_project(_ONE_CHAT_VERTEX_PROJECT):
        await ensure_conversation_titles(
            sessions=sessions,
            service=_shared_sessions(),
            owner=user_id,
            token=str(token.get("token") or ""),
        )
    from hushh_mcp.one_adk.conversation_identity import chat_counts

    return {
        "user_id": user_id,
        **chat_counts(response),
        "conversations": [
            {
                "id": session.id,
                "title": _session_title(session),
                "category": category,
                "category_source": category_source,
                "status": "active",
                "model": None,
                "message_count": sum(1 for event in session.events if _event_text(event)),
                "created_at": None,
                "updated_at": session.last_update_time,
                "last_message_at": session.last_update_time,
            }
            for session in sessions
            for category, category_source in [_session_category_projection(session)]
        ],
    }


# At most this many shared requests are re-checked per history load.
_MAX_CONSENT_ACCESS_CHECKS = 10


async def _consent_access_for_history(
    owner: str, state: Any
) -> tuple[dict[str, str], dict[str, str]]:
    """``(invocation_id -> bundle_id, bundle_id -> ended outcome)`` for this load.

    A bundle latched as ended by a model turn is ended. Otherwise its current
    outcome is read (requester-bound) so a revoke is honoured on the very next
    history load, before any new turn runs. A failed read redacts: the safe
    direction, for this response only.
    """
    from hushh_mcp.one_adk.consent_chat_admission import consent_history_access

    service = InformationRequestService()

    async def lookup(owner_id, bundle_id):
        if bundle_id.startswith("finance:"):
            from hushh_mcp.one_adk.finance_share_context import finance_lifecycle
            from hushh_mcp.services.finance_sharing_service import finance_review_authority

            return finance_lifecycle(await finance_review_authority(owner_id, bundle_id))
        return await service.get(requester_user_id=owner_id, bundle_id=bundle_id)

    return await consent_history_access(owner, state, lookup=lookup)


@router.get("/api/one/agent-chat/history/{conversation_id}", dependencies=HUB_CHAT_GUARD)
async def conversation_history(
    conversation_id: str,
    limit: int = Query(default=50, ge=1, le=100),
    before: str | None = Query(default=None, max_length=160),
    token: dict = Depends(require_vault_owner_chat_key),
):
    user_id = str(token["user_id"])
    session = await _shared_sessions().get_session(
        app_name=ONE_APP_NAME, user_id=user_id, session_id=conversation_id
    )
    if session is None:
        raise HTTPException(status_code=404, detail="Conversation not found.")
    submitted_discovery_ids = {
        source_id for event in session.events if (source_id := _submitted_source_id(event))
    }
    call_providers = _call_providers(session.events)
    consent_by_invocation, consent_ended = await _consent_access_for_history(user_id, session.state)
    result = project_conversation_history(
        session.events,
        conversation_id,
        limit,
        before_id=before,
        session_state=session.state,
        consent_by_invocation=consent_by_invocation,
        consent_ended=consent_ended,
        project_event=lambda event: (
            _event_text(event),
            _safe_agent_history_metadata(event, submitted_discovery_ids, call_providers),
        ),
    )
    result.update(
        turn={"pending": newest_turn_pending(session.events)},
        consentOutcomes=continued_outcomes(session.state),
        consentAccessEnded=consent_ended,
    )
    return result


@router.get("/api/one/agent-chat/information-requests/{bundle_id}/conversation")
async def information_request_conversation(
    bundle_id: uuid.UUID,
    token: dict = Depends(hub_content_chat_owner),
):
    """The requester's own conversation that sent this request, after unlock.

    A push about an answered request carries only the bundle id; the conversation
    lives in the requester's sealed history, which only their chat key opens.
    """
    owner = str(token["user_id"])
    wanted = str(bundle_id)
    response = await _shared_sessions().list_sessions(app_name=ONE_APP_NAME, user_id=owner)
    for session in sorted(response.sessions, key=lambda item: item.last_update_time, reverse=True):
        for event in session.events:
            metadata = _record(event.custom_metadata) or {}
            card = _record(metadata.get("card")) or {}
            if (
                metadata.get("kind") == "information_request_submission_v1"
                and str(card.get("bundleId") or "") == wanted
            ):
                return {"conversationId": session.id}
    raise HTTPException(status_code=404, detail="Conversation not found.")


@router.patch("/api/one/agent-chat/conversations/{conversation_id}", dependencies=HUB_CHAT_GUARD)
async def rename_conversation(
    conversation_id: str,
    payload: RenameConversation,
    token: dict = Depends(require_vault_owner_chat_key),
):
    sessions = _shared_sessions()
    update_category = "category" in payload.model_fields_set
    if update_category and hasattr(sessions, "update_conversation_metadata"):
        session = await sessions.update_conversation_metadata(
            app_name=ONE_APP_NAME,
            user_id=str(token["user_id"]),
            session_id=conversation_id,
            title=payload.title,
            category=payload.category,
            update_category=True,
        )
    else:
        session = await sessions.set_title(
            app_name=ONE_APP_NAME,
            user_id=str(token["user_id"]),
            session_id=conversation_id,
            title=payload.title or "",
        )
    if session is None:
        raise HTTPException(status_code=404, detail="Conversation not found.")
    category, category_source = _session_category_projection(session)
    return {
        "id": session.id,
        "title": _session_title(session),
        "category": category,
        "category_source": category_source,
        "status": "active",
        "message_count": len(session.events),
        "updated_at": session.last_update_time,
        "last_message_at": session.last_update_time,
    }


@router.delete("/api/one/agent-chat/conversations/{conversation_id}")
async def delete_conversation(
    conversation_id: str,
    token: dict = Depends(require_vault_owner_token),
):
    # No plaintext and no Shared placement needed: an owner whose agent moved still
    # erases their own hub conversation row, matched by id.
    deleted = await _shared_sessions().delete_owned_session(
        app_name=ONE_APP_NAME, user_id=str(token["user_id"]), session_id=conversation_id
    )
    if not deleted:
        raise HTTPException(status_code=404, detail="Conversation not found.")
    return {"conversation_id": conversation_id, "deleted": True}


# ── Queued input: messages sent while One is still working ─────────────────
# Owner-bound by the VAULT_OWNER token, no chat key. Only enqueue carries text, so
# only it admits Shared owners alone; withdraw, status and stop return ids. Queued
# text stays in memory until the turn seals it or it is returned. See queued_input.py.


class EnqueueQueuedInput(BaseModel):
    client_message_id: str = Field(min_length=8, max_length=64)
    text: str = Field(min_length=1, max_length=4000)


def _queued_input_receipt(receipt: Any) -> dict[str, str]:
    return {"clientMessageId": receipt.client_message_id, "status": receipt.status}


@router.post("/api/one/agent-chat/runs/{conversation_id}/queue")
async def enqueue_queued_input(
    conversation_id: str,
    payload: EnqueueQueuedInput,
    token: dict = Depends(hub_content_owner),
):
    try:
        receipt = queued_input_registry.enqueue(
            str(token["user_id"]), conversation_id, payload.client_message_id, payload.text
        )
    except QueuedInputError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from None
    return _queued_input_receipt(receipt)


@router.delete("/api/one/agent-chat/runs/{conversation_id}/queue/{client_message_id}")
async def withdraw_queued_input(
    conversation_id: str,
    client_message_id: str,
    token: dict = Depends(require_vault_owner_token),
):
    try:
        receipt = queued_input_registry.withdraw(
            str(token["user_id"]), conversation_id, client_message_id
        )
    except QueuedInputError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from None
    return _queued_input_receipt(receipt)


@router.get("/api/one/agent-chat/runs/{conversation_id}/queue")
async def queued_input_status(
    conversation_id: str,
    ids: list[str] = Query(default_factory=list, max_length=16),
    token: dict = Depends(require_vault_owner_token),
):
    try:
        receipts = queued_input_registry.status(str(token["user_id"]), conversation_id, ids)
    except QueuedInputError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from None
    return {"receipts": [_queued_input_receipt(receipt) for receipt in receipts]}


@router.post("/api/one/agent-chat/runs/{conversation_id}/stop")
async def stop_agent_turn(
    conversation_id: str,
    token: dict = Depends(require_vault_owner_token),
):
    """End the running turn at its next step; queued messages come back unsent.

    ``stopped`` is false when no turn of this conversation runs in this process;
    the client then stops reading and sends what it queued as the next turn.
    """
    settlement = queued_input_registry.request_stop(str(token["user_id"]), conversation_id)
    if settlement is None:
        return {"stopped": False, "returned": []}
    return {"stopped": True, "returned": list(settlement.returned)}


# ── Proposal mode: action search and structured proposals ────────────────────


class ActionSearchRequest(BaseModel):
    query: str = Field(min_length=1, max_length=2048)
    context: dict[str, Any] | None = None
    limit: int = Field(default=10, ge=1, le=20)


@router.post("/api/one/actions/search", dependencies=[Depends(require_pod_process)])
async def search_actions_endpoint(
    payload: ActionSearchRequest,
    request: Request,
    token: dict = Depends(hub_content_owner),
):
    """Return related generated capabilities for a natural-language query.

    This is a read-only search. No action is executed.
    """
    from hushh_mcp.one_adk.action_retrieval import search_actions_for_command_palette

    query = payload.query.strip()
    if not query:
        raise HTTPException(status_code=400, detail="Query must not be empty.")

    app_runtime_state: dict[str, Any] = {}
    if isinstance(payload.context, dict):
        # Only redacted routing fields cross this search boundary. The action
        # gateway remains the execution authority and revalidates everything.
        for key in ("screen", "available_action_ids", "executable_action_ids"):
            value = payload.context.get(key)
            if key == "screen" and isinstance(value, str):
                app_runtime_state[key] = value
            elif (
                key != "screen"
                and isinstance(value, list)
                and all(isinstance(item, str) for item in value)
            ):
                app_runtime_state[key] = value[:100]
    screen = request.headers.get("x-hushh-screen")
    if screen:
        app_runtime_state["screen"] = screen

    try:
        results = search_actions_for_command_palette(
            query,
            {"actions": list_action_gateway_actions()},
            app_runtime_state=app_runtime_state,
            limit=payload.limit,
        )
    except Exception:
        logger.exception("action_search_failed")
        raise HTTPException(status_code=500, detail="Search temporarily unavailable.")

    return {
        "status": "ok",
        "query": query,
        "total": len(results),
        "results": results,
    }
