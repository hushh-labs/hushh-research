# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Pod-scoped ADK BaseToolset for Verified Financial Advisors (RIAs) in One.

Reads strictly through the Hub's signed, sealed ``advisors`` owner feed in
Private Pod mode. Supports advisor discovery with CRD/SEC verification metadata,
fee and commission disclosures, structured Advisor Review Brief drafting with
zero silent sharing, and confirmation-gated enquiry or consultation booking
proposals backed by ``advisor_reviews``.
"""

from __future__ import annotations

import asyncio
import secrets
from contextlib import contextmanager
from contextvars import ContextVar
from typing import Any, Literal, Protocol

from google.adk.agents.readonly_context import ReadonlyContext
from google.adk.tools import FunctionTool
from google.adk.tools.base_tool import BaseTool
from google.adk.tools.base_toolset import BaseToolset, ToolPredicate
from google.adk.tools.tool_context import ToolContext

from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
from hushh_mcp.one_adk.state_keys import STATE_PENDING_DIRECTIVE, STATE_USER_ID
from hushh_mcp.runtime_settings import pod_mode

AdvisorActionKind = Literal["enquiry", "consultation_booking"]
REGULATOR_VERIFY_REMINDER = (
    "Verify any advisor's registration, disciplinary history, and Form ADV disclosures "
    "independently on FINRA BrokerCheck (https://brokercheck.finra.org) or SEC IAPD "
    "(https://adviserinfo.sec.gov) before sharing data or paying fees."
)


class AdvisorsReadPort(Protocol):
    """Owner-scoped read boundary for verified financial advisors and review status."""

    async def read_advisors(self, owner_id: str) -> dict[str, Any]: ...


class OwnerFeedAdvisorsPort:
    """AdvisorsReadPort backed by the Hub's signed, sealed 'advisors' owner feed."""

    def __init__(self, client: Any = None) -> None:
        self._client = client

    def _resolve_client(self) -> Any:
        if self._client is None:
            from hushh_mcp.services.pod_owner_feed_client import owner_feed_client

            resolved = owner_feed_client()
        elif callable(self._client) and not hasattr(self._client, "read"):
            resolved = self._client()
        else:
            resolved = self._client
        if resolved is None:
            raise RuntimeError("Advisors owner feed client is unavailable.")
        return resolved

    async def read_advisors(self, owner_id: str) -> dict[str, Any]:
        clean_owner = str(owner_id or "").strip()
        if not clean_owner:
            raise PermissionError("Advisors owner is required.")
        client = self._resolve_client()
        projection = await asyncio.to_thread(client.read, "advisors", clean_owner)
        if not isinstance(projection, dict):
            raise RuntimeError("Advisors owner feed projection is invalid.")
        return projection


_advisors_port: ContextVar[AdvisorsReadPort | None] = ContextVar("pod_advisors_port", default=None)


@contextmanager
def pod_advisor_scope(*, advisors_port: AdvisorsReadPort | None = None):
    """Bind a request-scoped AdvisorsReadPort for one pod turn."""
    token = _advisors_port.set(advisors_port)
    try:
        yield
    finally:
        _advisors_port.reset(token)


def _clean_text(value: object, *, limit: int) -> str:
    text = " ".join(str(value or "").split()).strip()
    return "".join(ch for ch in text if ch.isprintable())[:limit].strip()


def _admit_owner(tool_context: ToolContext) -> tuple[str | None, dict[str, Any] | None]:
    state = getattr(tool_context, "state", None)
    if state is None:
        return None, {
            "status": "blocked",
            "code": "ADVISOR_AUTH_REQUIRED",
            "message": "Advisor tools require an authenticated chat session.",
        }
    if state.get(STATE_EXECUTION_SURFACE) != "typed_chat":
        return None, {
            "status": "blocked",
            "code": "ADVISOR_TYPED_ONLY",
            "message": "Advisor tools are available only in typed chat.",
        }
    owner = str(state.get(STATE_USER_ID) or "").strip()
    if not owner or owner.startswith("anonymous:"):
        return None, {
            "status": "blocked",
            "code": "ADVISOR_OWNER_REQUIRED",
            "message": "Sign in as the owner to search or engage verified advisors.",
        }
    ctx_user = getattr(tool_context, "user_id", None)
    if ctx_user is not None and str(ctx_user) != owner:
        return None, {
            "status": "blocked",
            "code": "ADVISOR_OWNER_MISMATCH",
            "message": "Owner mismatch for Advisor request.",
        }
    return owner, None


async def _load_advisors_state(owner_id: str) -> dict[str, Any]:
    port = _advisors_port.get()
    if port is not None:
        return await port.read_advisors(owner_id)
    from hushh_mcp.one_adk.finance_accelerator_plugin import consume_active_finance_prefetch

    prefetched = await consume_active_finance_prefetch("advisors_feed", expected_owner_id=owner_id)
    if isinstance(prefetched, dict):
        return dict(prefetched)
    if pod_mode():
        return await OwnerFeedAdvisorsPort().read_advisors(owner_id)
    from hushh_mcp.services.pod_data_door import _read_advisors, project_advisors_state

    return dict(project_advisors_state(await _read_advisors(owner_id)))


def _regulator_url(crd: str | None) -> str:
    digits = "".join(ch for ch in str(crd or "") if ch.isdigit())
    if digits:
        return f"https://adviserinfo.sec.gov/individual/summary/{digits}"
    return "https://adviserinfo.sec.gov"


def _find_advisor_by_crd(advisors: list[dict[str, Any]], advisor_crd: str) -> dict[str, Any] | None:
    clean = _clean_text(advisor_crd, limit=64).lower()
    digits = "".join(ch for ch in clean if ch.isdigit())
    if not clean:
        return None
    for adv in advisors:
        if not isinstance(adv, dict):
            continue
        crd = str(adv.get("crd") or "").strip().lower()
        pref = str(adv.get("personRef") or "").strip().lower()
        name = str(adv.get("name") or "").strip().lower()
        if crd and (
            crd == clean or (digits and "".join(ch for ch in crd if ch.isdigit()) == digits)
        ):
            return adv
        if pref and pref == clean:
            return adv
        if name and name == clean:
            return adv
    return None


def _fit_rationale(adv: dict[str, Any], query: str, specialty: str) -> str:
    specialties = [str(s) for s in (adv.get("specialties") or []) if s]
    reasons: list[str] = []
    if adv.get("verified"):
        reasons.append("Verified RIA registration on One")
    if adv.get("connected"):
        reasons.append("already in your One connections")
    if specialty:
        matched_spec = [s for s in specialties if specialty.lower() in s.lower()]
        if matched_spec:
            reasons.append(f"covers {', '.join(matched_spec[:2])}")
    if query and not reasons:
        reasons.append(f"matches '{query}'")
    if not reasons and specialties:
        reasons.append(f"focuses on {', '.join(specialties[:2])}")
    return "; ".join(reasons) if reasons else "Verified financial advisor in One directory"


async def get_advisor_setup_status(tool_context: ToolContext) -> dict[str, Any]:
    """Read the owner's current Financial Advisor setup posture, connected RIAs, and active review requests."""
    owner, err = _admit_owner(tool_context)
    if err is not None or owner is None:
        return err or {"status": "blocked", "code": "ADVISOR_AUTH_REQUIRED"}
    try:
        state = await _load_advisors_state(owner)
    except Exception:  # noqa: BLE001
        return {
            "status": "unavailable",
            "code": "ADVISORS_UNAVAILABLE",
            "message": "Your advisor setup status is temporarily unavailable right now.",
        }
    setup = dict(state.get("setupStatus") or {})
    requests = list(state.get("activeRequests") or [])
    advisors = list(state.get("advisors") or [])
    return {
        "status": "ok",
        "has_active_advisor": bool(setup.get("hasActiveAdvisor")),
        "active_review_count": int(setup.get("activeReviewCount") or 0),
        "pending_review_count": int(setup.get("pendingReviewCount") or 0),
        "connected_advisor_count": int(setup.get("connectedAdvisorCount") or 0),
        "directory_advisor_count": len(advisors),
        "active_requests": requests,
        "regulator_verify_reminder": REGULATOR_VERIFY_REMINDER,
    }


async def search_verified_advisors(
    tool_context: ToolContext,
    query: str = "",
    specialty: str = "",
    max_results: int = 5,
) -> dict[str, Any]:
    """Search verified Financial Advisors (RIAs) with CRD/SEC numbers, fee models, profile links, and fit rationale."""
    owner, err = _admit_owner(tool_context)
    if err is not None or owner is None:
        return err or {"status": "blocked", "code": "ADVISOR_AUTH_REQUIRED"}
    clean_query = _clean_text(query, limit=120)
    clean_specialty = _clean_text(specialty, limit=80)
    bounded_max = max(1, min(int(max_results or 5), 15))
    try:
        state = await _load_advisors_state(owner)
    except Exception:  # noqa: BLE001
        return {
            "status": "unavailable",
            "code": "ADVISORS_UNAVAILABLE",
            "message": "The verified advisor directory is temporarily unavailable right now.",
        }

    raw_advisors = [a for a in (state.get("advisors") or []) if isinstance(a, dict)]
    q_lower = clean_query.lower()
    spec_lower = clean_specialty.lower()

    scored: list[tuple[int, dict[str, Any]]] = []
    for adv in raw_advisors:
        searchable = " ".join(
            [
                str(adv.get("name") or ""),
                str(adv.get("firm") or ""),
                str(adv.get("crd") or ""),
                str(adv.get("secNumber") or ""),
                str(adv.get("bio") or ""),
                " ".join(str(s) for s in (adv.get("specialties") or [])),
            ]
        ).lower()
        spec_text = " ".join(str(s) for s in (adv.get("specialties") or [])).lower()
        if spec_lower and spec_lower not in spec_text and spec_lower not in searchable:
            continue
        if q_lower:
            tokens = [tok for tok in q_lower.split() if tok]
            if not all(tok in searchable for tok in tokens):
                continue
        score = 0
        if adv.get("connected"):
            score += 30
        if adv.get("ready"):
            score += 10
        if spec_lower and spec_lower in spec_text:
            score += 20
        if q_lower and q_lower in str(adv.get("name") or "").lower():
            score += 15
        scored.append((score, adv))

    scored.sort(key=lambda item: (item[0], str(item[1].get("name") or "")), reverse=True)
    results: list[dict[str, Any]] = []
    for _, adv in scored[:bounded_max]:
        crd = adv.get("crd")
        person_ref = adv.get("personRef")
        profile_url = adv.get("profileUrl") or (
            f"/one/finance/advisors/{crd}"
            if crd
            else (f"/one/connect/person/{person_ref}" if person_ref else None)
        )
        results.append(
            {
                "name": adv.get("name"),
                "firm": adv.get("firm"),
                "crd": crd,
                "sec_number": adv.get("secNumber"),
                "verified": bool(adv.get("verified", True)),
                "specialties": list(adv.get("specialties") or []),
                "fee_structure": adv.get("feeStructure")
                or "Disclosed in advisor plan prior to engagement",
                "commission_disclosure": adv.get("commissionDisclosure")
                or "Review Form ADV and FINRA BrokerCheck disclosures before engaging",
                "fit_rationale": _fit_rationale(adv, clean_query, clean_specialty),
                "profile_url": profile_url,
                "regulator_verify_url": _regulator_url(crd),
                "person_ref": person_ref,
                "connected": bool(adv.get("connected")),
                "ready": bool(adv.get("ready", True)),
            }
        )

    return {
        "status": "ok",
        "query": clean_query,
        "specialty": clean_specialty,
        "count": len(results),
        "advisors": results,
        "regulator_verify_reminder": REGULATOR_VERIFY_REMINDER,
    }


async def prepare_advisor_review_brief(
    advisor_crd: str,
    focus_topics: str,
    tool_context: ToolContext,
    include_portfolio_summary: bool = True,
) -> dict[str, Any]:
    """Draft a structured Advisor Review Brief with plain-English consent scope and fee-before-payment terms.

    Never shares portfolio data or submits an enquiry silently.
    """
    owner, err = _admit_owner(tool_context)
    if err is not None or owner is None:
        return err or {"status": "blocked", "code": "ADVISOR_AUTH_REQUIRED"}
    clean_crd = _clean_text(advisor_crd, limit=64)
    clean_topics_raw = _clean_text(focus_topics, limit=500)
    if not clean_crd:
        return {
            "status": "invalid_argument",
            "code": "ADVISOR_CRD_REQUIRED",
            "message": "Provide the advisor's CRD number or identifier to prepare a review brief.",
        }
    if not clean_topics_raw:
        return {
            "status": "invalid_argument",
            "code": "ADVISOR_TOPICS_REQUIRED",
            "message": "Provide at least one focus topic for the advisor review brief.",
        }

    topics = [
        part.strip() for part in clean_topics_raw.replace(";", ",").split(",") if part.strip()
    ][:10]

    matched_advisor: dict[str, Any] | None = None
    try:
        state = await _load_advisors_state(owner)
        matched_advisor = _find_advisor_by_crd(list(state.get("advisors") or []), clean_crd)
    except Exception:  # noqa: BLE001
        matched_advisor = None

    advisor_name = str((matched_advisor or {}).get("name") or f"Advisor CRD {clean_crd}")
    advisor_firm = (matched_advisor or {}).get("firm")
    resolved_crd = str((matched_advisor or {}).get("crd") or clean_crd)
    fee_structure = str(
        (matched_advisor or {}).get("feeStructure")
        or "Written fee schedule must be disclosed and approved before any payment."
    )
    commission_disclosure = str(
        (matched_advisor or {}).get("commissionDisclosure")
        or "Confirm fiduciary duty and any commission or product conflicts in Form ADV."
    )

    consent_scope = (
        "Scoped read-only portfolio summary for this advisor review only (no raw account credentials or trade authority)."
        if include_portfolio_summary
        else "Introductory goals and focus topics only (no portfolio holdings shared)."
    )

    return {
        "status": "draft_ready",
        "type": "advisor.review_brief",
        "shared_silently": False,
        "consent_required_before_sharing": True,
        "fee_confirmation_before_payment": True,
        "advisor": {
            "name": advisor_name,
            "firm": advisor_firm,
            "crd": resolved_crd,
            "sec_number": (matched_advisor or {}).get("secNumber"),
            "person_ref": (matched_advisor or {}).get("personRef"),
            "profile_url": (matched_advisor or {}).get("profileUrl")
            or f"/one/finance/advisors/{resolved_crd}",
            "regulator_verify_url": _regulator_url(resolved_crd),
            "fee_structure": fee_structure,
            "commission_disclosure": commission_disclosure,
        },
        "brief": {
            "focus_topics": topics,
            "include_portfolio_summary": bool(include_portfolio_summary),
            "consent_scope_plain_english": consent_scope,
            "fee_confirmation_terms": (
                "No payment is collected now. Any consultation or advisory fee must be "
                "presented in writing and explicitly confirmed by you before payment."
            ),
            "questions_to_confirm": [
                "Are you acting as a fiduciary at all times for this engagement?",
                "What is the total all-in fee structure (flat, hourly, or AUM) and are any commissions involved?",
                "What exact deliverables and timeline are included in the initial review?",
            ],
        },
        "regulator_verify_reminder": REGULATOR_VERIFY_REMINDER,
        "next_step": (
            "Review this brief. When ready, call propose_advisor_enquiry_or_booking to stage "
            "a confirmation-gated enquiry or consultation booking directly in Chat."
        ),
    }


async def propose_advisor_enquiry_or_booking(
    advisor_crd: str,
    action_kind: AdvisorActionKind,
    message: str,
    tool_context: ToolContext,
    preferred_slot: str = "",
) -> dict[str, Any]:
    """Stage a confirmation-gated advisor enquiry or consultation booking directly in Chat.

    Backed by advisor_reviews without redirecting the user to another tab.
    Nothing is submitted or charged until the owner confirms.
    """
    owner, err = _admit_owner(tool_context)
    if err is not None or owner is None:
        return err or {"status": "blocked", "code": "ADVISOR_AUTH_REQUIRED"}
    clean_crd = _clean_text(advisor_crd, limit=64)
    clean_msg = _clean_text(message, limit=1500)
    clean_slot = _clean_text(preferred_slot, limit=120)
    if action_kind not in ("enquiry", "consultation_booking"):
        return {
            "status": "invalid_argument",
            "code": "ADVISOR_ACTION_KIND_INVALID",
            "message": "action_kind must be 'enquiry' or 'consultation_booking'.",
        }
    if not clean_crd:
        return {
            "status": "invalid_argument",
            "code": "ADVISOR_CRD_REQUIRED",
            "message": "Provide the advisor's CRD number or identifier.",
        }
    if not clean_msg:
        return {
            "status": "invalid_argument",
            "code": "ADVISOR_MESSAGE_REQUIRED",
            "message": "Provide a brief message describing what you want to ask or discuss.",
        }

    matched_advisor: dict[str, Any] | None = None
    try:
        state = await _load_advisors_state(owner)
        matched_advisor = _find_advisor_by_crd(list(state.get("advisors") or []), clean_crd)
    except Exception:  # noqa: BLE001
        matched_advisor = None

    advisor_name = str((matched_advisor or {}).get("name") or f"Advisor CRD {clean_crd}")
    resolved_crd = str((matched_advisor or {}).get("crd") or clean_crd)
    person_ref = (matched_advisor or {}).get("personRef")
    proposal_id = f"adv_rev_{secrets.token_hex(10)}"
    confirm_label = (
        "Send advisor enquiry" if action_kind == "enquiry" else "Request consultation booking"
    )
    directive = {
        "kind": "action",
        "payload": {
            "actionId": "advisor_reviews.create",
            "type": "advisor_reviews.confirm",
            "proposalId": proposal_id,
            "backendRoute": "/api/one/finance/advisor-reviews",
            "actionKind": action_kind,
            "advisorCrd": resolved_crd,
            "advisorName": advisor_name,
            "advisorPersonRef": person_ref,
            "message": clean_msg,
            "preferredSlot": clean_slot or None,
            "feeConfirmedBeforePayment": True,
            "needsConfirmation": True,
            "confirmLabel": confirm_label,
        },
    }
    tool_context.state[f"{STATE_PENDING_DIRECTIVE}:advisor_action"] = directive
    return {
        "status": "confirmation_required",
        "type": "advisor_reviews.proposal",
        "proposal_id": proposal_id,
        "action_kind": action_kind,
        "advisor_crd": resolved_crd,
        "advisor_name": advisor_name,
        "advisor_person_ref": person_ref,
        "profile_url": (matched_advisor or {}).get("profileUrl")
        or f"/one/finance/advisors/{resolved_crd}",
        "regulator_verify_url": _regulator_url(resolved_crd),
        "message_text": clean_msg,
        "preferred_slot": clean_slot or None,
        "fee_confirmed_before_payment": True,
        "consent_required": True,
        "submitted": False,
        "confirm_label": confirm_label,
        "directive": directive,
        "message": (
            f"Ready to submit your {action_kind.replace('_', ' ')} to {advisor_name} (CRD {resolved_crd}). "
            "No data is shared and no fee is charged until you confirm."
        ),
    }


ADVISOR_TOOLS: tuple[Any, ...] = (
    get_advisor_setup_status,
    search_verified_advisors,
    prepare_advisor_review_brief,
    propose_advisor_enquiry_or_booking,
)


class AdvisorToolset(BaseToolset):
    """Pod-scoped ADK BaseToolset exposing verified Financial Advisor (RIA) tools."""

    name: str = "verified_advisors"

    def __init__(self, *, tool_filter: ToolPredicate | None = None) -> None:
        super().__init__(tool_filter=tool_filter)
        self._tools: tuple[BaseTool, ...] = tuple(FunctionTool(fn) for fn in ADVISOR_TOOLS)
        self.declared_tools: tuple[BaseTool, ...] = self._tools
        self.declared_names: tuple[str, ...] = tuple(tool.name for tool in self._tools)

    async def get_tools(
        self,
        readonly_context: ReadonlyContext | None = None,
    ) -> list[BaseTool]:
        if not pod_mode():
            return []
        state = getattr(readonly_context, "state", None)
        getter = getattr(state, "get", None)
        if callable(getter):
            surface = getter(STATE_EXECUTION_SURFACE)
            if surface is not None and surface != "typed_chat":
                return []
        return [tool for tool in self._tools if self._is_tool_selected(tool, readonly_context)]


__all__ = [
    "ADVISOR_TOOLS",
    "AdvisorActionKind",
    "AdvisorToolset",
    "AdvisorsReadPort",
    "OwnerFeedAdvisorsPort",
    "REGULATOR_VERIFY_REMINDER",
    "get_advisor_setup_status",
    "pod_advisor_scope",
    "prepare_advisor_review_brief",
    "propose_advisor_enquiry_or_booking",
    "search_verified_advisors",
]
