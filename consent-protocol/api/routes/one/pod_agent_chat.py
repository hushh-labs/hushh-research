"""Direct AG-UI chat and encrypted history; only an admitted owner app may enter."""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import uuid
from collections.abc import Awaitable, Callable
from typing import Annotated, Any, Literal

from ag_ui.core import RunAgentInput
from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.responses import JSONResponse
from pydantic import (
    BaseModel,
    ConfigDict,
    Discriminator,
    Field,
    Tag,
    ValidationError,
    model_validator,
)
from sse_starlette.sse import EventSourceResponse

from api.routes.external_connectors import (
    McpReviewRequest,
    PrivateConnectorRoute,
    _mcp_review_response,
)
from api.routes.one import pod_agent_chat_connectors, pod_browser, pod_command_proposals
from api.routes.one.agent_context import sanitize_agent_context
from api.routes.one.pod_chat_owner import owner_context
from api.routes.one.pod_consent_chat import admit_continuation
from api.routes.one.pod_native_chat_request import NativePodChatRequest
from api.routes.one.pod_turn import PodTurnRequest, _require_enabled
from hushh_mcp.one_adk import owner_style
from hushh_mcp.one_adk.account_context_contract import (
    ACCOUNT_CONTEXT_DESCRIPTION,
    ACCOUNT_CONTEXT_PARAMETERS,
    ACCOUNT_CONTEXT_TOOL,
    STATE_ACCOUNT_CONTEXT_ENABLED,
)
from hushh_mcp.one_adk.agent_tree import ONE_APP_NAME
from hushh_mcp.one_adk.agui_factory import _authenticated_capabilities
from hushh_mcp.one_adk.card_answer import STATE_WAITING_CARD, admit_waiting_card
from hushh_mcp.one_adk.connector_continuation import (
    STATE_CONNECTOR_CONTINUATION,
    admit_connector_continuation,
)
from hushh_mcp.one_adk.conversation_identity import (
    REQUEST_MAIN_CHAT,
    canonical_main_chat_id,
    chat_counts,
    main_chat_role,
    recent_chats,
    resolved_main_chat_role,
)
from hushh_mcp.one_adk.conversation_search import (
    ConversationSearchRequest,
    InvalidSearchCursor,
    search_conversations,
)
from hushh_mcp.one_adk.email_specialist_context import STATE_MAIL_CHOICES, admit_mail_choices
from hushh_mcp.one_adk.encrypted_session_service import ConversationTitleConflict, title_revision
from hushh_mcp.one_adk.finance_a2ui import STATE_DEV_FINANCE_VISUALS
from hushh_mcp.one_adk.finance_chat_cards import STATE_PORTFOLIO_SWITCH_ENABLED
from hushh_mcp.one_adk.history_descriptors import (
    _event_text,
    _safe_agent_history_metadata,
    _session_category_projection,
    _session_title,
    _submitted_source_id,
)
from hushh_mcp.one_adk.history_projection import _call_providers, project_conversation_history
from hushh_mcp.one_adk.information_request_submission import RecordInformationRequestSubmission
from hushh_mcp.one_adk.location_chat_proposal import (
    STATE_LOCATION_CHAT_CONTINUATION,
    STATE_LOCATION_CHAT_CONVERSATION,
    STATE_LOCATION_CHAT_REVIEW,
    STATE_LOCATION_CHAT_TIMED_APPROVAL,
    admit_location_chat_continuation,
    admit_location_chat_review,
    pod_location_chat_enabled,
)
from hushh_mcp.one_adk.mcp_call_approval import STATE_MCP_APPROVAL, admit_resume_receipt
from hushh_mcp.one_adk.mcp_turn_scope import STATE_MCP_CONFIGURATION, admit_turn_configurations
from hushh_mcp.one_adk.multimodal_attachments import (
    STATE_CHAT_ATTACHMENTS,
    validate_turn_attachments,
)
from hushh_mcp.one_adk.native_pod_chat import AdmittedNativePodTurn, NativeMcpDecision
from hushh_mcp.one_adk.native_portfolio_context import (
    NativePortfolioContext,
    resolve_native_portfolio,
)
from hushh_mcp.one_adk.nws_turn_context import STATE_NWS_REPORT, admit_nws_report
from hushh_mcp.one_adk.pending_email_draft import (
    STATE_PENDING_EMAIL_DRAFT,
    admit_pending_email_draft,
)
from hushh_mcp.one_adk.plaid_connector_tools import (
    STATE_PLAID_AUTHORITATIVE_CONNECTED,
    STATE_PLAID_CLIENT_READY,
    STATE_PLAID_POSTURE,
    STATE_PLAID_RESULT,
    is_plaid_fast_unconnected,
)
from hushh_mcp.one_adk.plaid_turn_admission import (
    admit_plaid_continuation,
    admit_plaid_posture,
)
from hushh_mcp.one_adk.pod_agui_context import PodChatContext
from hushh_mcp.one_adk.pod_agui_lifetime import _ACTIVE_THREADS
from hushh_mcp.one_adk.pod_chat_stream import pod_chat_events
from hushh_mcp.one_adk.pod_chat_tool_admission import (
    PodChatToolAdmissionError,
    admit_pod_chat_tools,
)
from hushh_mcp.one_adk.pod_chat_transport import (
    attach_pod_chat_frames,
    conversation_owned_by_other,
    step_may_have_finished,
    stop_active_turn,
    subscribe_owner_run_events,
    turn_is_preparing,
)
from hushh_mcp.one_adk.portfolio_context_contract import (
    PORTFOLIO_CONTEXT_DESCRIPTION,
    PORTFOLIO_CONTEXT_TOOL,
    STATE_NATIVE_PORTFOLIO_READ,
    STATE_PORTFOLIO_CONTEXT_ENABLED,
    portfolio_context_parameters,
    portfolio_context_version,
)
from hushh_mcp.one_adk.prompt_kernel import FIRST_CHAT_QUESTION, STATE_FIRST_CHAT_QUESTION
from hushh_mcp.one_adk.queued_input import QueuedInputError
from hushh_mcp.one_adk.queued_input import registry as queued_input_registry
from hushh_mcp.one_adk.receipt_client_tools import STATE_RECEIPT_RESULT
from hushh_mcp.one_adk.receipt_turn_admission import (
    admit_receipt_continuation,
)
from hushh_mcp.one_adk.request_secrets import store_request_secret
from hushh_mcp.one_adk.run_errors import NATIVE_CHAT_TRANSPORT
from hushh_mcp.one_adk.specialist_focus import (
    STATE_SPECIALIST_FOCUS,
    SpecialistFocusInvalid,
    admit_specialist_focus,
)
from hushh_mcp.one_adk.turn_location import STATE_TURN_LOCATION, admit_turn_location
from hushh_mcp.one_adk.wiki_recall_tools import (
    STATE_WIKI_CLIENT_READY,
    STATE_WIKI_HOT_DIGEST,
    STATE_WIKI_RESULT,
    pod_files_wiki_enabled,
)
from hushh_mcp.one_adk.wiki_turn_admission import (
    admit_wiki_continuation,
    admit_wiki_hot_digest,
)
from hushh_mcp.services.action_directive_ledger import ActionDirectiveAuthorityError
from hushh_mcp.services.external_mcp_client import ExternalMcpError
from hushh_mcp.services.message_feedback_service import MessageFeedbackError
from hushh_mcp.services.pod_owner_receipts import keep_receipt, new_receipt
from hushh_mcp.services.pod_subject_work import subject_revoked

router = APIRouter(
    prefix="/api/one/pod/agent-chat", tags=["personal-agent"], route_class=PrivateConnectorRoute
)
_STATE_NATIVE_ADK_CHAT = "hussh:native_adk_chat"


async def context(request: Request) -> PodChatContext:
    _require_enabled()
    result = PodChatContext(
        request.headers.get("authorization"),
        needs_key=True,
        browser_runtime=getattr(request.app.state, "browser_task_runtime", None),
    )
    await result.require_access()
    if getattr(request.app.state, "browser_composition", None) is not None:
        from hushh_mcp.services.pod_browser.composition import bind_browser_owner
        from hushh_mcp.services.pod_browser.task_contracts import BrowserOwnerAccess

        await bind_browser_owner(
            request.app,
            BrowserOwnerAccess(
                owner_id=result.owner,
                pod_id=result.hushh_id,
                incarnation=result._browser_incarnation,
                expires_at=int(result.claims["exp"]),
                environment="uat" if result.authority.environment == "uat" else "development",
                check=result._browser_access,
            ),
        )
        result.browser_runtime = getattr(request.app.state, "browser_task_runtime", None)
    return result


async def migration_context(request: Request) -> PodChatContext:
    _require_enabled()
    result = PodChatContext(
        request.headers.get("authorization"),
        needs_key=False,
        browser_runtime=getattr(request.app.state, "browser_task_runtime", None),
    )
    await result.require_access()
    return result


class SealedMigrationSession(BaseModel):
    model_config = ConfigDict(extra="ignore")

    app_name: str = Field(default=ONE_APP_NAME, min_length=1, max_length=128)
    user_id: str | None = Field(default=None, min_length=1, max_length=256)
    session_id: str = Field(min_length=1, max_length=256)
    payload_ciphertext: str = Field(min_length=1)
    payload_iv: str = Field(min_length=1)
    payload_tag: str = Field(min_length=1)
    payload_algorithm: str = Field(min_length=1)
    revision: int = Field(default=1, ge=1)
    updated_at: str = Field(default="")


class MigrationSessionImportRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    sessions: list[SealedMigrationSession] = Field(default_factory=list, max_length=1000)


@router.post("/migration/import")
async def import_migration_sessions(
    payload: MigrationSessionImportRequest,
    owner: PodChatContext = Depends(migration_context),
):
    from hushh_mcp.one_adk.pod_adk_session_repository import (
        PodAdkSessionRepository,
        PodAdkSessionUnavailable,
    )
    from hushh_mcp.services.pod_upgrade_admission import ADMISSION, pod_incarnation

    repo = owner.sessions._repository
    if not isinstance(repo, PodAdkSessionRepository):
        raise HTTPException(status_code=503, detail={"code": "POD_CHAT_RECOVERY_UNAVAILABLE"})
    for item in payload.sessions:
        if item.user_id is not None and item.user_id != owner.owner:
            raise HTTPException(status_code=403, detail={"code": "POD_CHAT_OWNER_MISMATCH"})
    permit = await ADMISSION.acquire_turn(incarnation=pod_incarnation())
    try:
        imported, skipped = await repo.import_sealed_sessions(
            user=owner.owner,
            sessions=[item.model_dump() for item in payload.sessions],
        )
    except PodAdkSessionUnavailable as exc:
        detail = str(exc)
        code = (
            "POD_CHAT_OWNER_MISMATCH"
            if "owner mismatch" in detail.lower()
            else "POD_CHAT_MIGRATION_INVALID"
        )
        status = 403 if code == "POD_CHAT_OWNER_MISMATCH" else 400
        raise HTTPException(status_code=status, detail={"code": code, "message": detail}) from None
    finally:
        await permit.release()
    return {"status": "imported", "imported": imported, "skipped": skipped}


@router.get("/capabilities")
async def capabilities(owner: PodChatContext = Depends(context)):
    # Discovery performs no model construction, turn admission or history write.
    from hushh_mcp.one_adk.morphy_a2ui import ONE_A2UI_CATALOG_ID
    from hushh_mcp.one_adk.morphy_a2ui_toolset import is_morphy_a2ui_available
    from hushh_mcp.services.action_gateway import list_action_gateway_actions

    if is_morphy_a2ui_available():
        location_enabled = pod_location_chat_enabled(getattr(owner.authority, "environment", None))
        native: dict[str, object] = {
            "nativeAdkChatVersion": 1,
            "nativeA2uiVersion": 1,
            "nativeA2uiCatalogId": ONE_A2UI_CATALOG_ID,
            "nativeFinanceVisualVersion": 2,
            # This agent accepts `receiptContext` turns and POST agent-chat/receipt-context.
            "nativeReceiptReadVersion": 1,
            "nativeAccountReadVersion": 1,
            "nativeLocationChatReview": location_enabled,
            "nativeLocationChatConversation": location_enabled,
        }
    else:
        native = {}

    from hushh_mcp.one_adk.multimodal_attachments import CHAT_MESSAGE_MAX_CHARS
    from hushh_mcp.services.pod_files.chat_staging import (
        CHAT_STAGING_RETENTION_DAYS,
        MAX_CHAT_ATTACHMENT_BYTES,
        MAX_CHAT_ATTACHMENTS_PER_TURN,
        MAX_CHAT_TURN_TOTAL_BYTES,
    )

    wiki_protocol = 0 if pod_files_wiki_enabled() else 1
    return {
        **_authenticated_capabilities,
        **native,
        "nativeMultimodalAttachments": True,
        "chatAttachmentLimits": {
            "maxFiles": MAX_CHAT_ATTACHMENTS_PER_TURN,
            "maxFileBytes": MAX_CHAT_ATTACHMENT_BYTES,
            "maxTurnBytes": MAX_CHAT_TURN_TOTAL_BYTES,
            "retentionDays": CHAT_STAGING_RETENTION_DAYS,
        },
        "chatMessageMaxChars": CHAT_MESSAGE_MAX_CHARS,
        "podCommandCheckpointVersion": 1,
        # This pod accepts `singleMemory` turns and PUT /api/one/pod/memory/document.
        "singleMemoryVersion": 1,
        # This pod accepts `pkmMemoryEnd` (Unicode code-point offset) and `pkmPageSensitivity`.
        "memoryBoundaryVersion": 1,
        # This pod accepts `pendingEmailDraft` in forwardedProps so open mail
        # draft cards can be revised across native and AG-UI follow-up turns.
        "pendingEmailDraftVersion": 1,
        # `pendingEmailDraft.others` too. A pod without this could send one of several open
        # drafts on a typed "send it", so the app tells such a pod about none of them.
        "severalEmailDraftsVersion": 1,
        # This pod accepts `mailChoices`, so a brief leaves out what the owner put away.
        "mailChoicesVersion": 1,
        # Legacy top-level capability pins stay within the range admitted by
        # already-shipped Production App Store / TestFlight binaries (v1) so pod
        # upgrades never break existing clients. Newer additive versions live in
        # `toolProtocols` under the forward-compatible expand-then-contract rule.
        "receiptToolVersion": 1,
        "plaidConnectorToolVersion": 1,
        "clientWikiRecallVersion": wiki_protocol,
        "toolProtocols": {
            "receipt": 3,
            "plaid": 1,
            "wiki": wiki_protocol,
        },
        "admittedActionIds": sorted(
            {"pkm.add", *(entry["action_id"] for entry in list_action_gateway_actions())}
        ),
    }


def trusted_state(input: RunAgentInput, owner: PodChatContext) -> tuple[dict, PodTurnRequest]:
    if any(message.role == "system" for message in input.messages):
        raise HTTPException(400, detail={"code": "AGENT_SYSTEM_MESSAGE_REFUSED"})
    forwarded = input.forwarded_props if isinstance(input.forwarded_props, dict) else {}
    hub_only = ("driveSearchSelection", "gmailInformationRequestWorkflowId")
    if input.context or any(forwarded.get(key) for key in hub_only):
        raise HTTPException(409, detail={"code": "POD_CHAT_AUTHORITY_UNAVAILABLE"})
    try:
        input.tools = admit_pod_chat_tools(input.tools)
    except PodChatToolAdmissionError:
        raise HTTPException(400, detail={"code": "AGENT_TOOL_NOT_ADMITTED"}) from None
    from ag_ui.core import Tool

    account_contract = forwarded.pop("accountContextContract", None)
    account_enabled = type(account_contract) is int and account_contract == 1
    if account_enabled:
        input.tools.append(
            Tool(
                name=ACCOUNT_CONTEXT_TOOL,
                description=ACCOUNT_CONTEXT_DESCRIPTION,
                parameters=ACCOUNT_CONTEXT_PARAMETERS,
            )
        )
    portfolio_version = portfolio_context_version(forwarded)
    portfolio_switch_contract = forwarded.pop("portfolioSwitchContract", None)
    portfolio_switch_enabled = (
        type(portfolio_switch_contract) is int and portfolio_switch_contract == 1
    )
    if portfolio_version:
        input.tools.append(
            Tool(
                name=PORTFOLIO_CONTEXT_TOOL,
                description=PORTFOLIO_CONTEXT_DESCRIPTION,
                parameters=portfolio_context_parameters(portfolio_version),
            )
        )
    return _trusted_turn_state(
        input.thread_id,
        forwarded,
        owner,
        account_enabled=account_enabled,
        portfolio_version=portfolio_version,
        portfolio_switch_enabled=portfolio_switch_enabled,
    )


def _trusted_turn_state(
    thread_id: str,
    forwarded: dict,
    owner: PodChatContext,
    *,
    account_enabled: bool = False,
    portfolio_version: int = 0,
    portfolio_switch_enabled: bool = False,
) -> tuple[dict, PodTurnRequest]:
    options = PodTurnRequest.model_validate(
        {
            "message": "Chat turn",
            "conversationId": thread_id,
            "singleMemory": forwarded.get("singleMemory") is True,
            **{
                key: forwarded[key]
                for key in (
                    "timezone",
                    "pkmContext",
                    "runtimeCredential",
                    "runtimeCredentialTransport",
                    "runtimeProvider",
                    "puppyDeviceId",
                    "vertexProject",
                    "vertexLocation",
                    "dataDoorGrants",
                )
                if key in forwarded and forwarded[key] is not None
            },
        }
    )
    try:
        focus = admit_specialist_focus(forwarded)
    except SpecialistFocusInvalid:
        raise HTTPException(400, detail={"code": "POD_CHAT_SPECIALIST_FOCUS_INVALID"}) from None
    screen_context = forwarded.get("screenContext")
    screen = sanitize_agent_context(screen_context if isinstance(screen_context, dict) else {})
    allow_client_wiki = not pod_files_wiki_enabled()
    try:
        wiki_hot_digest, wiki_client_ready = admit_wiki_hot_digest(
            forwarded, owner_admitted=allow_client_wiki
        )
    except ValueError:
        raise HTTPException(413, detail={"code": "POD_CHAT_WIKI_DIGEST_TOO_LARGE"}) from None
    if options.single_memory:
        wiki_hot_digest, wiki_client_ready = "", False
    try:
        plaid_posture, plaid_client_ready = admit_plaid_posture(forwarded, owner_admitted=True)
    except ValueError:
        raise HTTPException(413, detail={"code": "POD_CHAT_PLAID_POSTURE_TOO_LARGE"}) from None
    pod_environment = getattr(owner.authority, "environment", None)
    location_review = admit_location_chat_review(
        forwarded, owner_admitted=True, pod_environment=pod_environment
    )
    raw_pkm_memory_end = forwarded.get("pkmMemoryEnd")
    pkm_text = options.pkm_context or ""
    pkm_memory_end = (
        raw_pkm_memory_end
        if type(raw_pkm_memory_end) is int and 0 <= raw_pkm_memory_end <= len(pkm_text)
        else None
    )
    raw_turn_sens = forwarded.get("pkmPageSensitivity")
    turn_page_sensitivity: dict[str, str] | None = None
    if isinstance(raw_turn_sens, dict) and len(raw_turn_sens) <= 64:
        cleaned_sens: dict[str, str] = {}
        for k, v in raw_turn_sens.items():
            if isinstance(k, str) and 1 <= len(k.strip()) <= 64 and v in ("private", "standard"):
                cleaned_sens[k.strip().lower()] = v
        turn_page_sensitivity = cleaned_sens
    state = {
        STATE_ACCOUNT_CONTEXT_ENABLED: account_enabled,
        STATE_PORTFOLIO_CONTEXT_ENABLED: portfolio_version,
        STATE_PORTFOLIO_SWITCH_ENABLED: portfolio_switch_enabled,
        owner_style.STATE_OWNER_STYLE: owner_style.admit_owner_style(
            forwarded, owner_admitted=True
        ),
        owner_style.STATE_POD_STYLE_OWNER: owner.owner,
        STATE_TURN_LOCATION: admit_turn_location(forwarded),
        STATE_LOCATION_CHAT_REVIEW: location_review,
        STATE_LOCATION_CHAT_CONVERSATION: location_review
        and forwarded.get("locationChatConversation") is True,
        STATE_LOCATION_CHAT_TIMED_APPROVAL: location_review
        and forwarded.get("locationChatConversation") is True
        and forwarded.get("locationChatTimedApproval") is True,
        STATE_LOCATION_CHAT_CONTINUATION: admit_location_chat_continuation(
            forwarded, owner_admitted=True, pod_environment=pod_environment
        ),
        STATE_MCP_APPROVAL: admit_resume_receipt(
            forwarded, owner_id=owner.owner, conversation_id=thread_id
        ),
        STATE_MCP_CONFIGURATION: admit_turn_configurations(
            forwarded, owner_id=owner.owner, conversation_id=thread_id
        ),
        "temp:hussh:requested_person_selection": str(forwarded.get("personSelectionHandle") or "")[
            :128
        ],
        # As on the hub: only a draft-contract-2 app fills the card from the envelope.
        "temp:hussh:email_draft_envelope": forwarded.get("emailDraftContract") == 2,
        "temp:one_calendar_review_contract": type(forwarded.get("calendarReviewContract")) is int
        and forwarded.get("calendarReviewContract") == 1,
        "temp:hussh:email_read_coverage": forwarded.get("emailReadReceiptContract") == 2,
        "temp:one_execution_surface": "typed_chat",
        "temp:hussh:workspace_chat_admission": False,
        "hussh:user_id": owner.owner,
        "hussh:consent_token": store_request_secret(
            owner.authority.local_token(owner.claims), ttl_seconds=240
        ),
        "hussh:conversation_id": thread_id,
        "hussh:data_door_grants": {
            key: store_request_secret(value, ttl_seconds=240)
            for key, value in (options.data_door_grants or {}).items()
        },
        "hussh:timezone": options.timezone or "",
        "hussh:typed_chat_context": True,
        "hussh:screen": str(screen.get("screen") or "")[:64],
        STATE_SPECIALIST_FOCUS: focus,
        "hussh:voice_context": screen,
        "hussh:pkm_context": store_request_secret(options.pkm_context or "", ttl_seconds=240),
        **({"temp:hussh:memory_end": pkm_memory_end} if pkm_memory_end is not None else {}),
        **(
            {"temp:hussh:page_sensitivity": turn_page_sensitivity}
            if turn_page_sensitivity is not None
            else {}
        ),
        STATE_NWS_REPORT: admit_nws_report(forwarded, owner_admitted=True),
        STATE_WIKI_HOT_DIGEST: wiki_hot_digest,
        STATE_WIKI_CLIENT_READY: wiki_client_ready,
        STATE_PLAID_POSTURE: plaid_posture,
        STATE_PLAID_CLIENT_READY: plaid_client_ready,
        STATE_CHAT_ATTACHMENTS: validate_turn_attachments(forwarded.get("chatAttachments")),
        STATE_CONNECTOR_CONTINUATION: admit_connector_continuation(forwarded),
        REQUEST_MAIN_CHAT: forwarded.get("mainChat") is True,
        STATE_PENDING_EMAIL_DRAFT: admit_pending_email_draft(forwarded),
        STATE_MAIL_CHOICES: admit_mail_choices(forwarded),
        STATE_FIRST_CHAT_QUESTION: bool(
            isinstance(screen_context, dict)
            and screen_context.get("first_chat_question") == FIRST_CHAT_QUESTION
        ),
        STATE_WAITING_CARD: admit_waiting_card(forwarded),
    }
    return state, options


def _stream_response(frames, *, transport: str = "ag-ui") -> EventSourceResponse:
    # The shutdown drain guard frames its restart error by this header.
    return EventSourceResponse(
        frames,
        headers={
            "Cache-Control": "no-cache, no-store, no-transform",
            "X-Accel-Buffering": "no",
            "X-One-Chat-Transport": transport,
        },
    )


async def _native_chat(input: NativePodChatRequest, owner: PodChatContext) -> EventSourceResponse:
    forwarded = dict(input.forwarded_props)
    if input.attachments and "chatAttachments" not in forwarded:
        forwarded["chatAttachments"] = [item.to_descriptor() for item in input.attachments]
    try:
        state, options = _trusted_turn_state(
            input.thread_id, forwarded, owner, account_enabled=input.account_context
        )
    except (ValidationError, ValueError, owner_style.OwnerStyleError):
        raise HTTPException(400, detail={"code": "POD_CHAT_REQUEST_INVALID"}) from None
    except ActionDirectiveAuthorityError:
        raise HTTPException(409, detail={"code": "MCP_REVIEW_CHANGED"}) from None
    except ExternalMcpError as exc:
        raise HTTPException(400, detail={"code": exc.code}) from None

    decision = (
        NativeMcpDecision(input.decision.interrupt_id, input.decision.confirmed)
        if input.decision is not None
        else None
    )
    if bool(state[STATE_MCP_APPROVAL]) != bool(decision and decision.confirmed):
        raise HTTPException(409, detail={"code": "MCP_REVIEW_CHANGED"})
    from hushh_mcp.one_adk.morphy_a2ui_toolset import is_morphy_a2ui_available

    finance_only = input.visual_mode == "finance-dev"
    if not is_morphy_a2ui_available():
        raise HTTPException(409, detail={"code": "POD_CHAT_FINANCE_VISUALS_UNAVAILABLE"})
    state["temp:hussh:split_dynamic_context"] = True
    state[_STATE_NATIVE_ADK_CHAT] = True
    state[STATE_DEV_FINANCE_VISUALS] = finance_only
    await owner.require_access()
    from hushh_mcp.services.pod_chat_approvals import admit

    await admit(owner, state)
    in_pod_financial_mirror = None
    from hushh_mcp.one_adk.native_portfolio_context import (
        STATE_IN_POD_PORTFOLIO_MIRROR,
        STATE_PORTFOLIO_THREAD_ID,
    )

    state[STATE_PORTFOLIO_THREAD_ID] = input.thread_id
    state["temp:one_authenticated_pod_owner"] = owner.owner
    # Mirror owner-saved Finance verdicts from the unlocked turn context into this pod's
    # owner-scoped RAM cache so subsequent Voice or Chat turns stay aligned too.
    saved_verdicts = (
        state.get("hussh:voice_context", {}).get("saved_stock_verdicts")
        if isinstance(state.get("hussh:voice_context"), dict)
        else None
    )
    if isinstance(saved_verdicts, dict) and saved_verdicts:
        try:
            from hushh_mcp.one_adk.live_portfolio_valuation import record_recent_committee_verdict

            for sym, entry in saved_verdicts.items():
                if isinstance(entry, dict) and entry.get("decision"):
                    record_recent_committee_verdict(
                        owner_id=owner.owner,
                        ticker=sym,
                        decision=str(entry.get("decision")),
                        summary=str(entry.get("summary") or ""),
                        updated_at=str(entry.get("updated_at") or ""),
                    )
        except Exception:  # noqa: BLE001
            pass
    if input.portfolio_context or input.plaid_context:
        try:
            from hushh_mcp.services.pod_pkm_resolver import ready_pod_pkm_store

            # None while the first build after a start is still running: this turn
            # reads finance from the device, exactly as when no mirror exists.
            pod_store = await ready_pod_pkm_store(owner.owner)
            if pod_store is not None:
                in_pod_financial_mirror = await pod_store.read_financial_mirror(
                    owner.owner, expected_owner_id=owner.owner
                )
        except PermissionError:
            raise HTTPException(403, detail={"code": "POD_CHAT_PORTFOLIO_OWNER_REQUIRED"}) from None
        except Exception:  # noqa: BLE001 - ordinary mirror absence falls back cleanly to device bridge
            in_pod_financial_mirror = None

    portfolio_snapshot_obj = (
        in_pod_financial_mirror.get("portfolio_snapshot")
        if isinstance(in_pod_financial_mirror, dict)
        else None
    )
    portfolio_holdings_obj = (
        portfolio_snapshot_obj.get("holdings") if isinstance(portfolio_snapshot_obj, dict) else None
    )
    has_in_pod_portfolio_positions = isinstance(portfolio_holdings_obj, dict) and bool(
        portfolio_holdings_obj.get("positions")
    )
    portfolio_mirror = in_pod_financial_mirror if has_in_pod_portfolio_positions else None
    plaid_mirror = (
        in_pod_financial_mirror
        if isinstance(in_pod_financial_mirror, dict)
        and (
            isinstance(in_pod_financial_mirror.get("financial.derived_v1"), dict)
            or isinstance(in_pod_financial_mirror.get("nws_report"), dict)
            or isinstance(in_pod_financial_mirror.get("financial.accounts"), dict)
            or isinstance(in_pod_financial_mirror.get("accounts"), dict)
            or isinstance(in_pod_financial_mirror.get("cashflow"), dict)
        )
        else None
    )

    portfolio = None
    if input.portfolio_context:
        state[STATE_PORTFOLIO_CONTEXT_ENABLED] = 2
        state[STATE_NATIVE_PORTFOLIO_READ] = True
        if portfolio_mirror is not None:
            state[STATE_IN_POD_PORTFOLIO_MIRROR] = portfolio_mirror
        portfolio = NativePortfolioContext(
            owner.owner,
            input.thread_id,
            input.run_id,
            _portfolio_binding(owner),
            prefetched_mirror=portfolio_mirror,
        )
    plaid = None
    if input.plaid_context:
        from hushh_mcp.one_adk.native_plaid_context import NativePlaidContext

        state[STATE_PLAID_CLIENT_READY] = True
        if plaid_mirror is not None:
            state[STATE_PLAID_AUTHORITATIVE_CONNECTED] = True
        elif isinstance(in_pod_financial_mirror, dict):
            state[STATE_PLAID_AUTHORITATIVE_CONNECTED] = False
        plaid = NativePlaidContext(
            owner.owner,
            input.thread_id,
            input.run_id,
            _portfolio_binding(owner),
            prefetched_mirror=plaid_mirror,
            fast_unconnected=is_plaid_fast_unconnected(state),
        )
    receipts = None
    if (input.receipt_context or input.account_context) and not finance_only:
        from hushh_mcp.one_adk.native_receipt_context import NativeReceiptContext

        receipts = NativeReceiptContext(
            owner.owner,
            input.thread_id,
            input.run_id,
            _portfolio_binding(owner),
            receipts=input.receipt_context,
            account=input.account_context,
        )
    turn = AdmittedNativePodTurn(
        input.thread_id, input.run_id, state, input.message, decision, portfolio, plaid, receipts
    )
    return _stream_response(owner.stream_native(options, turn), transport=NATIVE_CHAT_TRANSPORT)


def _portfolio_binding(owner: PodChatContext) -> bytes:
    from hushh_mcp.services.chat_key import current_request_chat_key

    holder = current_request_chat_key()
    key = holder.key_for(owner.owner) if holder is not None else None
    subject = owner.claims.get("subject_id")
    version = owner.claims.get("version")
    if key is None or not isinstance(subject, str) or not subject or type(version) is not int:
        raise HTTPException(403, detail={"code": "POD_CHAT_PORTFOLIO_OWNER_REQUIRED"})
    return hashlib.sha256(key + f"{version}:{subject}".encode()).digest()


@router.post("/portfolio-context", status_code=204)
async def finish_native_portfolio_read(
    request: Request, owner: PodChatContext = Depends(context)
) -> Response:
    from json import loads

    await owner.require_access()
    raw = bytearray()
    try:
        async with asyncio.timeout(5):
            async for chunk in request.stream():
                if len(raw) + len(chunk) > 65_536:
                    raise HTTPException(413, detail={"code": "POD_CHAT_PORTFOLIO_RESULT_TOO_LARGE"})
                raw.extend(chunk)
    except TimeoutError:
        raise HTTPException(408, detail={"code": "POD_CHAT_PORTFOLIO_REQUEST_EXPIRED"}) from None
    try:
        body = loads(raw)
        if not isinstance(body, dict) or set(body) != {"threadId", "runId", "requestId", "result"}:
            raise ValueError
        if any(not isinstance(body[key], str) for key in ("threadId", "runId", "requestId")):
            raise ValueError
        await owner.require_access()
        accepted = resolve_native_portfolio(
            owner=owner.owner,
            thread=body["threadId"],
            run=body["runId"],
            request_id=body["requestId"],
            binding=_portfolio_binding(owner),
            result=body["result"],
        )
    except (ValueError, RecursionError):
        raise HTTPException(400, detail={"code": "POD_CHAT_PORTFOLIO_RESULT_INVALID"}) from None
    if not accepted:
        raise HTTPException(409, detail={"code": "POD_CHAT_PORTFOLIO_REQUEST_EXPIRED"})
    return Response(status_code=204)


@router.post("/plaid-context", status_code=204)
async def finish_native_plaid_read(
    request: Request, owner: PodChatContext = Depends(context)
) -> Response:
    from json import loads

    from hushh_mcp.one_adk.native_plaid_context import resolve_native_plaid

    await owner.require_access()
    raw = bytearray()
    try:
        async with asyncio.timeout(15):
            async for chunk in request.stream():
                if len(raw) + len(chunk) > 131_072:
                    raise HTTPException(413, detail={"code": "POD_CHAT_PLAID_RESULT_TOO_LARGE"})
                raw.extend(chunk)
    except TimeoutError:
        raise HTTPException(408, detail={"code": "POD_CHAT_PLAID_REQUEST_EXPIRED"}) from None
    try:
        body = loads(raw)
        if not isinstance(body, dict) or set(body) != {"threadId", "runId", "requestId", "result"}:
            raise ValueError
        if any(not isinstance(body[key], str) for key in ("threadId", "runId", "requestId")):
            raise ValueError
        await owner.require_access()
        accepted = resolve_native_plaid(
            owner=owner.owner,
            thread=body["threadId"],
            run=body["runId"],
            request_id=body["requestId"],
            binding=_portfolio_binding(owner),
            result=body["result"],
        )
    except (ValueError, RecursionError):
        raise HTTPException(400, detail={"code": "POD_CHAT_PLAID_RESULT_INVALID"}) from None
    if not accepted:
        raise HTTPException(409, detail={"code": "POD_CHAT_PLAID_REQUEST_EXPIRED"})
    return Response(status_code=204)


@router.post("/receipt-context", status_code=204)
async def finish_native_receipt_read(
    request: Request, owner: PodChatContext = Depends(context)
) -> Response:
    from json import loads

    from hushh_mcp.one_adk.native_receipt_context import resolve_native_receipt

    await owner.require_access()
    raw = bytearray()
    try:
        async with asyncio.timeout(15):
            async for chunk in request.stream():
                # The closed result is at most 64 KiB; the rest is the three identifiers.
                if len(raw) + len(chunk) > 66_560:
                    raise HTTPException(413, detail={"code": "POD_CHAT_RECEIPT_RESULT_TOO_LARGE"})
                raw.extend(chunk)
    except TimeoutError:
        raise HTTPException(408, detail={"code": "POD_CHAT_RECEIPT_REQUEST_EXPIRED"}) from None
    try:
        body = loads(raw)
        if not isinstance(body, dict) or set(body) != {"threadId", "runId", "requestId", "result"}:
            raise ValueError
        if any(not isinstance(body[key], str) for key in ("threadId", "runId", "requestId")):
            raise ValueError
        await owner.require_access()
        accepted = resolve_native_receipt(
            owner=owner.owner,
            thread=body["threadId"],
            run=body["runId"],
            request_id=body["requestId"],
            binding=_portfolio_binding(owner),
            result=body["result"],
        )
    except (ValueError, RecursionError):
        raise HTTPException(400, detail={"code": "POD_CHAT_RECEIPT_RESULT_INVALID"}) from None
    if not accepted:
        raise HTTPException(409, detail={"code": "POD_CHAT_RECEIPT_REQUEST_EXPIRED"})
    return Response(status_code=204)


def _turn_transport(value: Any) -> str:
    if isinstance(value, NativePodChatRequest):
        return value.transport
    if isinstance(value, dict) and "transport" in value:
        return "native-adk-v1"
    return "ag-ui"


PodChatRequest = Annotated[
    Annotated[NativePodChatRequest, Tag("native-adk-v1")] | Annotated[RunAgentInput, Tag("ag-ui")],
    Discriminator(_turn_transport),
]


@router.post("")
async def chat(input: PodChatRequest, owner: PodChatContext = Depends(context)):
    from api.middlewares.rate_limit import admit_chat_turn
    from hushh_mcp.services.pod_chat_message_delete import finish_deletes

    await admit_chat_turn(owner.owner, input.thread_id)

    # A message deleted while One was replying leaves before the model reads this chat again.
    if not _turn_running(owner, input.thread_id):
        await finish_deletes(owner, app_name=ONE_APP_NAME, conversation_id=input.thread_id)
    if isinstance(input, NativePodChatRequest):
        return await _native_chat(input, owner)
    return await _legacy_chat(input, owner)


async def _legacy_chat(input: RunAgentInput, owner: PodChatContext) -> EventSourceResponse:
    try:
        from hushh_mcp.one_adk.pod_mcp_restore import restore_resume

        input = await restore_resume(owner, input)
        state, options = trusted_state(input, owner)
    except (ValidationError, ValueError, owner_style.OwnerStyleError):
        raise HTTPException(400, detail={"code": "POD_CHAT_REQUEST_INVALID"}) from None
    except ActionDirectiveAuthorityError:
        raise HTTPException(409, detail={"code": "MCP_REVIEW_CHANGED"}) from None
    except ExternalMcpError as exc:
        raise HTTPException(400, detail={"code": exc.code}) from None
    forwarded = input.forwarded_props if isinstance(input.forwarded_props, dict) else {}
    await owner.require_access()
    from hushh_mcp.services.pod_chat_approvals import admit

    await admit(owner, state)
    try:
        state[STATE_RECEIPT_RESULT] = await admit_receipt_continuation(
            forwarded,
            owner_id=owner.owner,
            conversation_id=input.thread_id,
            messages=input.messages,
            execution_head=lambda: None,
            load_session=lambda: owner.sessions.get_session(
                app_name=ONE_APP_NAME, user_id=owner.owner, session_id=input.thread_id
            ),
        )
    except (ValueError, KeyError, TypeError):
        raise HTTPException(403, detail={"code": "POD_CHAT_RECEIPT_NOT_ADMITTED"}) from None
    try:
        if not pod_files_wiki_enabled():
            state[STATE_WIKI_RESULT] = await admit_wiki_continuation(
                forwarded,
                owner_id=owner.owner,
                conversation_id=input.thread_id,
                messages=input.messages,
                execution_head=lambda: None,
                load_session=lambda: owner.sessions.get_session(
                    app_name=ONE_APP_NAME, user_id=owner.owner, session_id=input.thread_id
                ),
            )
        else:
            forwarded.pop("wikiToolResults", None)
            state[STATE_WIKI_RESULT] = ""
    except (ValueError, KeyError, TypeError):
        raise HTTPException(403, detail={"code": "POD_CHAT_WIKI_NOT_ADMITTED"}) from None
    try:
        state[STATE_PLAID_RESULT] = await admit_plaid_continuation(
            forwarded,
            owner_id=owner.owner,
            conversation_id=input.thread_id,
            messages=input.messages,
            execution_head=lambda: None,
            load_session=lambda: owner.sessions.get_session(
                app_name=ONE_APP_NAME, user_id=owner.owner, session_id=input.thread_id
            ),
        )
    except (ValueError, KeyError, TypeError):
        raise HTTPException(403, detail={"code": "POD_CHAT_PLAID_NOT_ADMITTED"}) from None
    state.update(await admit_continuation(forwarded, input, owner, ONE_APP_NAME))
    state["temp:hussh:split_dynamic_context"] = not bool(
        state.get("temp:hussh:consent_continuation")
    )
    await owner.require_access()
    agent = await owner.build_agent(options)
    # Never merge client state or forward credentials into SDK/session state.
    admitted = input.model_copy(update={"state": state, "forwarded_props": {}})
    return _stream_response(
        pod_chat_events(agent, admitted, owner_id=owner.owner, subject_id=owner.subject_id)
    )


@router.post("/search")
async def search_chat_history(
    input: ConversationSearchRequest,
    request: Request,
    owner: PodChatContext = Depends(context),
):
    from hushh_mcp.one_adk.consent_chat_admission import consent_history_access
    from hushh_mcp.services.pod_consent_read import PodConsentReadPort

    async def consent(session):
        return await consent_history_access(
            owner.owner, session.state, lookup=PodConsentReadPort(owner).lookup
        )

    async def without_deleted(session):
        return (await _without_deleted_messages(owner, session.id, session, settled=False))[:2]

    try:
        result = await search_conversations(
            input,
            owner=owner.owner,
            sessions=owner.sessions,
            consent=consent,
            check_access=owner.require_access,
            disconnected=request.is_disconnected,
            without_deleted=without_deleted,
        )
    except InvalidSearchCursor:
        raise HTTPException(400, detail="Invalid search continuation") from None
    return JSONResponse(result, headers={"Cache-Control": "no-store"})


@router.get("/conversations/{user_id}")
async def conversations(
    user_id: str, limit: int = Query(5, ge=1, le=20), owner: PodChatContext = Depends(context)
):
    if user_id != owner.owner:
        raise HTTPException(403, detail={"code": "POD_CHAT_OWNER_MISMATCH"})
    try:
        response = await owner.sessions.list_sessions(
            app_name=ONE_APP_NAME, user_id=owner.owner, limit=limit
        )
    except TypeError:
        response = await owner.sessions.list_sessions(app_name=ONE_APP_NAME, user_id=owner.owner)
    owner.prepare_first_reply()
    from hushh_mcp.services.pod_chat_message_delete import readable_sessions

    sessions = await readable_sessions(
        getattr(owner, "log", None), owner.owner, recent_chats(response.sessions, limit)
    )
    from hushh_mcp.one_adk.pod_chat_titles import schedule_missing_titles

    schedule_missing_titles(owner, sessions)
    # Old clients could stamp multiple rows as Main. Deterministically expose the
    # newest Main as canonical and keep older conflicting legacy Mains readable as
    # secondary chats so Main always resolves and zero history is lost.
    canonical_main_id = canonical_main_chat_id(response.sessions)
    return {
        "user_id": owner.owner,
        **chat_counts(response),
        "conversations": [
            {
                "id": session.id,
                "title": _session_title(session),
                "title_revision": title_revision(session),
                "is_main_chat": resolved_main_chat_role(session, canonical_main_id),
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


class AddressReview(BaseModel):
    model_config = ConfigDict(extra="forbid")
    handle: str = Field(pattern="^[a-f0-9]{32}$")


@router.post("/conversations/{conversation_id}/review-address")
async def review_address(
    conversation_id: str, body: AddressReview, owner: PodChatContext = Depends(context)
):
    from types import SimpleNamespace

    from hushh_mcp.one_adk.address_review import reveal
    from hushh_mcp.one_adk.pending_chat_reviews import address_snapshot

    def busy() -> bool:
        return conversation_id in _ACTIVE_THREADS or turn_is_preparing(owner.owner, conversation_id)

    async def current_review(*, final: bool = False) -> tuple[Any, tuple[str, str]] | None:
        if busy():
            return None
        session = await owner.sessions.get_session(
            app_name=ONE_APP_NAME, user_id=owner.owner, session_id=conversation_id
        )
        if session is None:
            return None
        session, _, _ = await _without_deleted_messages(
            owner, conversation_id, session, settled=False
        )
        if final:
            await owner.require_access()
        snapshot = address_snapshot(session, owner.owner, conversation_id, body.handle)
        return (session, snapshot) if snapshot and not busy() else None

    try:
        async with asyncio.timeout(6):
            if first := await current_review():
                session, snapshot = first
                turn = SimpleNamespace(
                    user_id=owner.owner,
                    state={
                        "hussh:user_id": owner.owner,
                        "hussh:conversation_id": conversation_id,
                        "temp:one_execution_surface": "typed_chat",
                        "hussh:consent_token": store_request_secret(
                            owner.authority.local_token(owner.claims), ttl_seconds=10
                        ),
                    },
                )
                address = await reveal(
                    turn,
                    session.state,
                    owner.owner,
                    conversation_id,
                    body.handle,
                    live_turns={snapshot[0]},
                )
                if address:
                    # The owner can delete the exchange or narrow its scope while the
                    # provider is reading. The first session may be a detached snapshot.
                    latest = await current_review(final=True)
                    if latest and latest[1] == snapshot:
                        return JSONResponse(
                            {"address": address}, headers={"Cache-Control": "private, no-store"}
                        )
    except HTTPException:
        raise
    except Exception:  # noqa: BLE001 - connector failures must not surface private data
        pass
    raise HTTPException(410, "Ask again to review this address.")


@router.get("/history/{conversation_id}")
async def history(
    conversation_id: str,
    limit: int = Query(50, ge=1, le=100),
    before: str | None = Query(default=None, max_length=160),
    owner: PodChatContext = Depends(context),
    transport: Literal["native-adk-v1"] | None = None,
    restore_reviews: bool = False,
):
    pending_before_read = conversation_id in _ACTIVE_THREADS or turn_is_preparing(
        owner.owner, conversation_id
    )
    session = await owner.sessions.get_session(
        app_name=ONE_APP_NAME, user_id=owner.owner, session_id=conversation_id
    )
    if session is None:
        if pending_before_read or turn_is_preparing(owner.owner, conversation_id):
            return {
                "conversation_id": conversation_id,
                "messages": [],
                "turn": {"pending": True},
            }
        raise HTTPException(404, detail="Conversation not found.")
    session, deleted_ids, answered_cards = await _without_deleted_messages(
        owner, conversation_id, session, settled=not pending_before_read
    )
    submitted = {source for event in session.events if (source := _submitted_source_id(event))}
    providers = _call_providers(session.events)
    from hushh_mcp.one_adk.consent_chat_admission import consent_history_access
    from hushh_mcp.one_adk.consent_continuation import continued_outcomes
    from hushh_mcp.services.pod_consent_read import PodConsentReadPort

    consent_by_invocation, consent_ended = await consent_history_access(
        owner.owner,
        session.state,
        lookup=PodConsentReadPort(owner).lookup,
    )
    await owner.require_access()
    from hushh_mcp.one_adk.browser_activity_history import browser_activity_snapshots
    from hushh_mcp.one_adk.chat_task import receipt_text

    browser_snapshots = await browser_activity_snapshots(owner, session.events)
    result = project_conversation_history(
        session.events,
        conversation_id,
        limit,
        before_id=before,
        session_state=session.state,
        consent_by_invocation=consent_by_invocation,
        consent_ended=consent_ended,
        browser_activity_snapshots=browser_snapshots,
        project_event=lambda event: (
            _event_text(event) or receipt_text(event, conversation_id),
            _safe_agent_history_metadata(event, submitted, providers),
        ),
    )
    result["answeredCards"] = sorted(answered_cards)
    if deleted_ids and isinstance(result.get("messages"), list):
        result["messages"] = [
            item
            for item in result["messages"]
            if not (
                isinstance(item, dict)
                and str(item.get("id") or item.get("message_id") or "") in deleted_ids
            )
        ]
    # A completion can commit while this read holds an older snapshot. Keep it
    # pending for one more read rather than offering a duplicate turn.
    result["turn"] = {
        "pending": pending_before_read
        or conversation_id in _ACTIVE_THREADS
        or turn_is_preparing(owner.owner, conversation_id)
    }
    result["consentOutcomes"] = continued_outcomes(session.state)
    result["consentAccessEnded"] = consent_ended
    from hushh_mcp.one_adk.pod_mcp_restore import pending_reviews

    legacy_reviews = [] if transport else await pending_reviews(owner, session)
    legacy_handles = {value["reference"]["pendingHandle"] for value in legacy_reviews}
    native_reviews = (
        await pending_reviews(owner, session, use_native_ids=True)
        if transport or session.state.get(_STATE_NATIVE_ADK_CHAT) is True
        else []
    )
    result["mcpReviews"] = [
        {"interruptId": value["interruptId"], "reference": value["reference"]}
        for value in legacy_reviews
    ] + [
        {
            "interruptId": value["interruptId"],
            "reference": value["reference"],
            "transport": "native-adk-v1",
        }
        for value in native_reviews
        if value["reference"]["pendingHandle"] not in legacy_handles
    ]
    if restore_reviews and not before and not result["turn"]["pending"]:
        from hushh_mcp.one_adk.pending_chat_reviews import active_reviews

        reviews = await active_reviews(session, owner.owner, conversation_id)
        await owner.require_access()
        if (
            reviews
            and conversation_id not in _ACTIVE_THREADS
            and not turn_is_preparing(owner.owner, conversation_id)
        ):
            result["activeReviews"] = reviews
    return result


async def _without_deleted_messages(
    owner: PodChatContext, conversation_id: str, session: Any, *, settled: bool
) -> tuple[Any, frozenset[str], set[str]]:
    """The conversation as the owner left it, finishing any delete that was only marked."""
    from hushh_mcp.one_adk.chat_exchange_removal import without_deleted
    from hushh_mcp.services.pod_chat_message_delete import (
        finish_deletes,
        history_marks_for_conversation,
    )

    log = getattr(owner, "log", None)
    deleted, answered = await history_marks_for_conversation(
        log, owner_id=owner.owner, conversation_id=conversation_id
    )
    changed = (
        without_deleted(session, exchanges=deleted.exchanges, single_messages=deleted.one_side)
        if deleted.message_ids and session.events
        else None
    )
    if changed is None:
        return session, deleted.message_ids, answered
    if settled:
        # When a turn is saving instead, this read already leaves the messages out.
        with contextlib.suppress(RuntimeError):
            await finish_deletes(
                owner, app_name=ONE_APP_NAME, conversation_id=conversation_id, deleted=deleted
            )
    return changed[0], deleted.message_ids, answered


class BrowserActivityHistoryRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    conversation_id: str = Field(min_length=1, max_length=160, pattern=r"^[A-Za-z0-9_.:-]+$")
    task_id: str = Field(pattern=r"^browser_[a-f0-9]{32}$")


@router.post("/browser-activity")
async def browser_activity(
    input: BrowserActivityHistoryRequest,
    request: Request,
    access: pod_browser.ObserveOwner,
    owner: PodChatContext = Depends(context),
):
    from hushh_mcp.one_adk.browser_activity_history import record_browser_activity
    from hushh_mcp.services.pod_browser.contracts import BrowserRefused

    await owner.require_access()
    if access.owner_id != owner.owner or access.pod_id != owner.hushh_id:
        raise HTTPException(403, detail={"code": "BROWSER_ACTIVITY_OWNER_MISMATCH"})
    try:
        snapshot = await pod_browser.runtime(request).read(access, input.task_id)
        return await record_browser_activity(owner, input.conversation_id, snapshot)
    except BrowserRefused as exc:
        raise pod_browser.refusal(exc) from None
    except ValueError:
        raise HTTPException(409, detail={"code": "BROWSER_ACTIVITY_NOT_ADMITTED"}) from None


class Rename(BaseModel):
    undo_title_revision: uuid.UUID | None = None
    title: str | None = Field(default=None, min_length=1, max_length=160)
    category: str | None = Field(default=None, max_length=32)

    @model_validator(mode="after")
    def _require_mutation(self) -> Rename:
        if self.undo_title_revision is not None:
            if self.model_fields_set != {"undo_title_revision"}:
                raise ValueError("Undo accepts only the latest title revision.")
            return self
        if self.title is None and "category" not in self.model_fields_set:
            raise ValueError("Provide title or category.")
        return self


async def _require_secondary(owner: PodChatContext, conversation_id: str) -> None:
    session = await owner.sessions.get_session(
        app_name=ONE_APP_NAME, user_id=owner.owner, session_id=conversation_id
    )
    if session is None:
        raise HTTPException(404, detail="Conversation not found.")
    if session.id != conversation_id or main_chat_role(session) is not False:
        raise HTTPException(409, detail={"code": "CHAT_IDENTITY_PROTECTED"})


@router.patch("/conversations/{conversation_id}")
async def rename(conversation_id: str, payload: Rename, owner: PodChatContext = Depends(context)):
    from hushh_mcp.services.pod_upgrade_admission import ADMISSION, pod_incarnation

    update_category = "category" in payload.model_fields_set
    permit = await ADMISSION.acquire_turn(incarnation=pod_incarnation())
    try:
        await _require_secondary(owner, conversation_id)
        if payload.undo_title_revision is not None:
            session = await owner.sessions.update_conversation_metadata(
                app_name=ONE_APP_NAME,
                user_id=owner.owner,
                session_id=conversation_id,
                undo_title_revision=str(payload.undo_title_revision),
            )
        elif update_category and hasattr(owner.sessions, "update_conversation_metadata"):
            session = await owner.sessions.update_conversation_metadata(
                app_name=ONE_APP_NAME,
                user_id=owner.owner,
                session_id=conversation_id,
                title=payload.title,
                category=payload.category,
                update_category=True,
            )
        else:
            session = await owner.sessions.set_title(
                app_name=ONE_APP_NAME,
                user_id=owner.owner,
                session_id=conversation_id,
                title=payload.title or "",
            )
    except ConversationTitleConflict:
        raise HTTPException(409, detail={"code": "CHAT_TITLE_CHANGED"}) from None
    finally:
        await permit.release()
    if session is None:
        raise HTTPException(404, detail="Conversation not found.")
    if payload.title is not None or payload.undo_title_revision is not None:
        from hushh_mcp.one_adk.pod_chat_transport import notify_conversation_title_changed

        notify_conversation_title_changed(owner.owner, session.id)
    category, category_source = _session_category_projection(session)
    revision = title_revision(session)
    return {
        "id": session.id,
        "title": _session_title(session),
        "title_revision": revision,
        "undoable": payload.title is not None and revision is not None,
        "is_main_chat": main_chat_role(session),
        "category": category,
        "category_source": category_source,
        "status": "active",
        "message_count": len(session.events),
        "updated_at": session.last_update_time,
        "last_message_at": session.last_update_time,
    }


@router.delete("/conversations/{conversation_id}")
async def delete(conversation_id: str, owner: PodChatContext = Depends(context)):
    from hushh_mcp.services.pod_upgrade_admission import ADMISSION, pod_incarnation

    permit = await ADMISSION.acquire_turn(incarnation=pod_incarnation())
    try:
        await _require_secondary(owner, conversation_id)
        deleted = await owner.sessions.delete_owned_session(
            app_name=ONE_APP_NAME, user_id=owner.owner, session_id=conversation_id
        )
    finally:
        await permit.release()
    if not deleted:
        raise HTTPException(404, detail="Conversation not found.")
    return {"conversation_id": conversation_id, "deleted": True}


@router.delete("/conversations/{conversation_id}/messages/{message_id}")
async def delete_message(
    conversation_id: str,
    message_id: str,
    owner: PodChatContext = Depends(owner_context),
):
    """Remove one whole exchange: this message, its paired side, and One's work between them."""
    from hushh_mcp.services.chat_key import request_has_chat_key
    from hushh_mcp.services.pod_chat_message_delete import delete_exchange

    # An app that sends no chat key cannot open the chat here; the next one that does finishes it.
    rewrite = request_has_chat_key(owner.owner) and not _turn_running(owner, conversation_id)

    receipt = await _seal_chat_mark(
        owner,
        conversation_id,
        lambda: delete_exchange(
            owner,
            app_name=ONE_APP_NAME,
            conversation_id=conversation_id,
            message_id=message_id,
            rewrite=rewrite,
        ),
        invalid_code="POD_CHAT_MESSAGE_ID_INVALID",
    )
    return {
        "conversation_id": receipt["conversation_id"],
        "message_id": receipt["message_id"],
        "deleted_message_ids": receipt["deleted_message_ids"],
        "deleted_invocation_ids": receipt["deleted_invocation_ids"],
        "deleted": True,
    }


@router.put("/conversations/{conversation_id}/answered-cards/{card_id}")
async def answer_card(
    conversation_id: str,
    card_id: str,
    owner: PodChatContext = Depends(owner_context),
):
    """Remember that the owner finished with one card, so a reload never offers it again."""
    from hushh_mcp.services.pod_chat_message_delete import record_answered_card

    return await _seal_chat_mark(
        owner,
        conversation_id,
        lambda: record_answered_card(
            owner.log,
            owner_id=owner.owner,
            conversation_id=conversation_id,
            card_id=card_id,
        ),
        invalid_code="POD_CHAT_CARD_ID_INVALID",
    )


async def _seal_chat_mark(
    owner: PodChatContext,
    conversation_id: str,
    seal: Callable[[], Awaitable[dict[str, Any]]],
    *,
    invalid_code: str,
) -> dict[str, Any]:
    """Seal one mark on a conversation this owner has, under a live turn permit."""
    from hushh_mcp.services.pod_upgrade_admission import ADMISSION, pod_incarnation

    exists = False
    projection = getattr(owner, "projection", None)
    if projection is not None:
        _, entries = await projection.snapshot()
        row = entries.get((ONE_APP_NAME, conversation_id))
        exists = bool(row) and not row.get("deleted")
    elif getattr(owner, "sessions", None) is not None:
        session = await owner.sessions.get_session(
            app_name=ONE_APP_NAME, user_id=owner.owner, session_id=conversation_id
        )
        exists = session is not None
    if not exists:
        raise HTTPException(404, detail="Conversation not found.")

    permit = await ADMISSION.acquire_turn(incarnation=pod_incarnation())
    try:
        await owner.require_access()
        try:
            return await seal()
        except ValueError as exc:
            raise HTTPException(400, detail={"code": invalid_code, "message": str(exc)}) from None
    finally:
        await permit.release()


def _turn_running(owner: PodChatContext, conversation_id: str) -> bool:
    return conversation_id in _ACTIVE_THREADS or turn_is_preparing(owner.owner, conversation_id)


async def _require_only_main(owner: PodChatContext, conversation_id: str) -> None:
    """Admit only the one verified Main chat; two claims stay readable and untouched."""
    listed = await owner.sessions.list_sessions(app_name=ONE_APP_NAME, user_id=owner.owner)
    mains = [item.id for item in listed.sessions if main_chat_role(item) is True]
    if mains == [conversation_id]:
        return
    if conversation_id not in {item.id for item in listed.sessions}:
        raise HTTPException(404, detail="Conversation not found.")
    raise HTTPException(409, detail={"code": "CHAT_IDENTITY_PROTECTED"})


@router.post("/conversations/{conversation_id}/clear")
async def clear_main_chat(conversation_id: str, owner: PodChatContext = Depends(context)):
    """Empty Main's messages. Main itself, saved Memory and other chats stay."""
    from hushh_mcp.services.pod_upgrade_admission import ADMISSION, pod_incarnation

    permit = await ADMISSION.acquire_turn(incarnation=pod_incarnation())
    try:
        for _attempt in range(3):
            await _require_only_main(owner, conversation_id)
            # A turn that starts after this check is settled by the compare-and-swap.
            if _turn_running(owner, conversation_id):
                raise HTTPException(409, detail={"code": "POD_CHAT_BUSY"})
            session = await owner.sessions.clear_main_session(
                app_name=ONE_APP_NAME, user_id=owner.owner, session_id=conversation_id
            )
            if session is not None:
                break
        else:
            raise HTTPException(409, detail={"code": "POD_CHAT_BUSY"})
    finally:
        await permit.release()
    return {
        "conversation_id": conversation_id,
        "cleared": True,
        "is_main_chat": True,
        "title": _session_title(session),
        "message_count": 0,
        "updated_at": session.last_update_time,
    }


@router.post("/connectors/{connector_id}/mcp/review")
async def review_mcp(
    connector_id: str, body: "McpReviewRequest", owner: PodChatContext = Depends(context)
):
    from hushh_mcp.one_adk.pod_mcp_review import prepare_private_review

    return await _mcp_review_response(
        prepare_private_review, owner=owner, connector_id=connector_id, body=body
    )


# ── Queued input: messages sent while One is still working ─────────────────
# The same owner-bound registry the hub uses (queued_input.py), keyed by this pod's
# owner. Only enqueue carries text; it stays in this process until the running turn
# seals it into the conversation or it is returned to the app.


class EnqueueQueuedInput(BaseModel):
    client_message_id: str = Field(min_length=8, max_length=64)
    text: str = Field(min_length=1, max_length=4000)


def _receipt(receipt: Any) -> dict[str, str]:
    return {"clientMessageId": receipt.client_message_id, "status": receipt.status}


@router.post("/runs/{conversation_id}/queue")
async def enqueue_queued_input(
    conversation_id: str,
    payload: EnqueueQueuedInput,
    owner: PodChatContext = Depends(owner_context),
):
    if subject_revoked(owner.subject_id):
        raise HTTPException(403, detail={"code": "POD_CHAT_SESSION_CHANGED"})
    try:
        receipt = queued_input_registry.enqueue(
            owner.owner,
            conversation_id,
            payload.client_message_id,
            payload.text,
            subject_id=owner.subject_id,
        )
    except QueuedInputError as exc:
        raise HTTPException(400, detail=str(exc)) from None
    return _receipt(receipt)


@router.delete("/runs/{conversation_id}/queue/{client_message_id}")
async def withdraw_queued_input(
    conversation_id: str, client_message_id: str, owner: PodChatContext = Depends(owner_context)
):
    try:
        receipt = queued_input_registry.withdraw(owner.owner, conversation_id, client_message_id)
    except QueuedInputError as exc:
        raise HTTPException(400, detail=str(exc)) from None
    return _receipt(receipt)


@router.get("/runs/{conversation_id}/queue")
async def queued_input_status(
    conversation_id: str,
    ids: list[str] = Query(default_factory=list, max_length=16),
    owner: PodChatContext = Depends(owner_context),
):
    try:
        receipts = queued_input_registry.status(owner.owner, conversation_id, ids)
    except QueuedInputError as exc:
        raise HTTPException(400, detail=str(exc)) from None
    return {"receipts": [_receipt(receipt) for receipt in receipts]}


@router.get("/events")
async def stream_owner_run_events(owner: PodChatContext = Depends(owner_context)):
    """Lightweight per-owner turn lifecycle events for live cross-device mirroring."""
    return _stream_response(subscribe_owner_run_events(owner.owner, subject_id=owner.subject_id))


@router.get("/runs/{conversation_id}/stream")
async def attach_agent_turn_stream(
    conversation_id: str, owner: PodChatContext = Depends(owner_context)
):
    """Attach a live mirror observer to an in-flight turn (replays frames + live tail)."""
    attached = attach_pod_chat_frames(owner.owner, conversation_id, subject_id=owner.subject_id)
    if attached is None:
        return Response(status_code=204)
    transport, frames = attached
    return EventSourceResponse(
        frames,
        headers={
            "Cache-Control": "no-cache, no-store, no-transform",
            "X-Accel-Buffering": "no",
            "X-One-Chat-Transport": transport,
        },
    )


async def _keep_stop_receipt(transport_status: str, uncertain: bool) -> None:
    """Only the press that ended a reply reads "cancelled"; a repeat or a late one does not."""
    if transport_status == "cancelled":
        await keep_receipt(new_receipt("reply_stopped", step_may_have_finished=uncertain))


@router.post("/runs/{conversation_id}/stop")
async def stop_agent_turn(conversation_id: str, owner: PodChatContext = Depends(owner_context)):
    """Cancel an active running or preparing turn and settle it promptly; idempotent when idle.

    ``stepMayHaveFinished`` is present when a step was already running: what it sent
    cannot be pulled back, so the app must not say that nothing happened.
    """
    uncertain = (
        {"stepMayHaveFinished": True}
        if step_may_have_finished(owner.owner, conversation_id)
        else {}
    )
    settlement = queued_input_registry.request_stop(owner.owner, conversation_id)
    if settlement is not None:
        transport_status = await stop_active_turn(owner.owner, conversation_id, cancel_active=True)
        await _keep_stop_receipt(transport_status, bool(uncertain))
        reason = "settling" if transport_status == "settling" else "cancelled"
        return {
            "stopped": True,
            "returned": list(settlement.returned),
            "reason": reason,
            **uncertain,
        }
    transport_status = await stop_active_turn(owner.owner, conversation_id, cancel_active=False)
    await _keep_stop_receipt(transport_status, bool(uncertain))
    if transport_status in ("cancelled", "settling"):
        return {"stopped": True, "returned": [], "reason": transport_status, **uncertain}
    if queued_input_registry.has_settled_conversation(owner.owner, conversation_id):
        return {"stopped": True, "returned": [], "reason": "already_idle"}
    if conversation_owned_by_other(
        owner.owner, conversation_id
    ) or queued_input_registry.has_other_owner_conversation(owner.owner, conversation_id):
        return {"stopped": False, "returned": [], "reason": "not_owner"}
    return {"stopped": True, "returned": [], "reason": "already_idle"}


class ApprovalChange(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    revision: int = Field(ge=0)
    category: Literal[
        "connect_requests", "info_requests", "location_requests", "direct_messages", "all"
    ]
    enabled: bool


@router.get("/approvals")
async def read_approvals(response: Response, owner: PodChatContext = Depends(owner_context)):
    from hushh_mcp.services.pod_chat_approvals import current

    response.headers["Cache-Control"] = "no-store"
    try:
        record, _ = await asyncio.wait_for(current(owner), timeout=3)
        await owner.require_access()
        return record
    except TimeoutError:
        raise HTTPException(503, "Preferences unavailable.") from None


@router.put("/approvals")
async def update_approvals(
    body: ApprovalChange, response: Response, owner: PodChatContext = Depends(owner_context)
):
    from api.routes.one.pod_session import verified_session
    from hushh_mcp.services.pod_chat_approvals import change
    from hushh_mcp.services.pod_commit_log import PodLogConflict
    from hushh_mcp.services.pod_session_authority import ROLE_APP, SCOPE_POD_CONFIG

    verified_session(owner.authorization, role=ROLE_APP, scope=SCOPE_POD_CONFIG)
    response.headers["Cache-Control"] = "no-store"
    try:
        return await asyncio.wait_for(
            change(owner, body.revision, body.category, body.enabled), timeout=4
        )
    except ValueError:
        raise HTTPException(422, "Choose one permission.") from None
    except PodLogConflict:
        raise HTTPException(409, "Preferences changed. Try again.") from None
    except TimeoutError:
        raise HTTPException(503, "Preferences unavailable.") from None


# ── Ratings: ids and two closed enums, stored in this pod (pod_message_feedback) ──


class MessageFeedbackRequest(BaseModel):
    conversation_id: str = Field(max_length=200)
    message_id: str = Field(max_length=200)
    rating: Literal["up", "down"] | None = None
    report_reason: Literal["offensive", "harmful", "inaccurate", "other"] | None = None


@router.get("/feedback")
async def read_feedback(
    conversation_id: str = Query(max_length=200), owner: PodChatContext = Depends(owner_context)
):
    from hushh_mcp.services import pod_message_feedback

    return await pod_message_feedback.read_feedback(
        owner.log, owner=owner.owner, hushh_id=owner.hushh_id, conversation=conversation_id
    )


@router.put("/feedback")
async def write_feedback(
    payload: MessageFeedbackRequest, owner: PodChatContext = Depends(owner_context)
):
    from hushh_mcp.services import pod_message_feedback
    from hushh_mcp.services.pod_upgrade_admission import ADMISSION, pod_incarnation

    try:
        conversation, message, rating, reason = pod_message_feedback.normalize_feedback(
            conversation_ref=payload.conversation_id,
            message_ref=payload.message_id,
            rating=payload.rating,
            report_reason=payload.report_reason,
        )
        if not await pod_message_feedback.conversation_exists(ONE_APP_NAME, conversation):
            raise MessageFeedbackError(
                "That conversation does not exist.", code="CONVERSATION_NOT_FOUND"
            )
    except MessageFeedbackError as exc:
        raise HTTPException(400, detail={"code": exc.code, "message": str(exc)}) from None
    permit = await ADMISSION.acquire_turn(incarnation=pod_incarnation())
    try:
        await owner.require_access()
        return await pod_message_feedback.record_feedback(
            owner.log,
            owner=owner.owner,
            hushh_id=owner.hushh_id,
            conversation=conversation,
            message=message,
            rating=rating,
            report_reason=reason,
        )
    finally:
        await permit.release()


# Settings' connector refresh and login, and voice proposals, on the same prefix and
# owner admission (pod_agent_chat_connectors.py, pod_command_proposals.py).
router.include_router(pod_agent_chat_connectors.router)
router.include_router(pod_command_proposals.router)


@router.post("/history/{conversation_id}/information-requests")
async def record_information_request_submission(
    conversation_id: str,
    payload: RecordInformationRequestSubmission,
    owner: PodChatContext = Depends(context),
):
    from api.routes.one.pod_consent_chat import record_request

    return await record_request(conversation_id, payload, owner, ONE_APP_NAME)


@router.get("/information-requests/{bundle_id}/conversation")
async def information_request_conversation(
    bundle_id: uuid.UUID,
    owner: PodChatContext = Depends(context),
):
    from api.routes.one.pod_consent_chat import find_request_conversation

    return await find_request_conversation(bundle_id, owner, ONE_APP_NAME)
