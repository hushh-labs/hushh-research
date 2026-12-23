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
import logging
import re
import secrets
from contextlib import contextmanager
from contextvars import ContextVar
from typing import Any, Literal, Protocol
from urllib.parse import quote, unquote

from google.adk.agents.readonly_context import ReadonlyContext
from google.adk.tools import FunctionTool
from google.adk.tools.base_tool import BaseTool
from google.adk.tools.base_toolset import BaseToolset, ToolPredicate
from google.adk.tools.tool_context import ToolContext

from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
from hushh_mcp.one_adk.state_keys import STATE_PENDING_DIRECTIVE, STATE_USER_ID
from hushh_mcp.runtime_settings import pod_mode

logger = logging.getLogger(__name__)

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


def _split_focus_topics(raw: str, *, limit: int = 10) -> list[str]:
    """Split semicolon/comma-separated topics without breaking inside parentheses or numbers like $1,452."""
    parts: list[str] = []
    buf: list[str] = []
    depth = 0
    length = len(raw)
    for idx, ch in enumerate(raw):
        if ch == "(":
            depth += 1
            buf.append(ch)
        elif ch == ")":
            depth = max(0, depth - 1)
            buf.append(ch)
        elif ch == ";" and depth == 0:
            chunk = "".join(buf).strip()
            if chunk:
                parts.append(chunk)
            buf = []
        elif ch == "," and depth == 0:
            prev_is_digit = idx > 0 and raw[idx - 1].isdigit()
            next_is_digit = idx + 1 < length and raw[idx + 1].isdigit()
            if prev_is_digit and next_is_digit:
                buf.append(ch)
            else:
                chunk = "".join(buf).strip()
                if chunk:
                    parts.append(chunk)
                buf = []
        else:
            buf.append(ch)
    tail = "".join(buf).strip()
    if tail:
        parts.append(tail)
    return parts[:limit]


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


def _extract_state_context(
    tool_context: ToolContext, owner: str
) -> tuple[dict[str, Any] | None, str, str]:
    """Read optional owner-bound in-pod portfolio mirror, investor persona, and locality."""
    state = getattr(tool_context, "state", None)
    getter = getattr(state, "get", None)
    mirror: dict[str, Any] | None = None
    persona = ""
    locality = ""
    if callable(getter):
        from hushh_mcp.one_adk.native_portfolio_context import (
            STATE_IN_POD_PORTFOLIO_MIRROR,
            STATE_PORTFOLIO_THREAD_ID,
            get_ephemeral_portfolio_mirror,
        )

        raw_mirror = getter(STATE_IN_POD_PORTFOLIO_MIRROR)
        if isinstance(raw_mirror, dict):
            mirror = dict(raw_mirror)
        else:
            thread_id = str(getter(STATE_PORTFOLIO_THREAD_ID) or "").strip()
            if not thread_id:
                inv_ctx = getattr(tool_context, "_invocation_context", None)
                session = getattr(inv_ctx, "session", None)
                thread_id = str(getattr(session, "id", "") or "").strip()
            if thread_id:
                ephemeral = get_ephemeral_portfolio_mirror(owner, thread_id)
                if isinstance(ephemeral, dict):
                    mirror = dict(ephemeral)

        raw_persona = getter("temp:kai_risk_profile") or getter("hussh:risk_profile") or ""
        if not raw_persona and isinstance(mirror, dict):
            nested_snap = mirror.get("portfolio_snapshot")
            raw_persona = (
                mirror.get("risk_profile")
                or mirror.get("investor_persona")
                or (nested_snap.get("risk_profile") if isinstance(nested_snap, dict) else "")
                or ""
            )
        persona = str(raw_persona or "").strip().lower()

        voice_ctx = getter("hussh:voice_context")
        if isinstance(voice_ctx, dict):
            if not persona:
                persona = (
                    str(voice_ctx.get("investor_persona") or voice_ctx.get("risk_profile") or "")
                    .strip()
                    .lower()
                )
            locality = str(
                voice_ctx.get("locality")
                or voice_ctx.get("city")
                or voice_ctx.get("location")
                or ""
            ).strip()
        if not persona:
            raw_pkm = getter("hussh:pkm_context")
            if raw_pkm:
                from hushh_mcp.one_adk.request_secrets import resolve_request_secret

                pkm_text = resolve_request_secret(raw_pkm, preserve_whitespace=True)
                match = re.search(
                    r"Financial\s*>\s*Investor\s+Profile\s*:\s*([^\r\n;]+)",
                    pkm_text,
                    re.IGNORECASE,
                )
                if match:
                    persona = match.group(1).strip().lower()
        if not locality:
            locality = str(getter("hussh:locality") or "").strip()
    return mirror, persona, locality


_SAFE_ADVISOR_ID_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,64}$")
_SAFE_PROFILE_URL_RE = re.compile(
    r"^/(?:marketplace(?:/ria\?riaId=[A-Za-z0-9_.%:-]{1,128})?|people/[A-Za-z0-9_.%:-]{1,128})$"
)


def _safe_advisor_id(raw: Any) -> str | None:
    text = str(raw or "").strip()
    if not text or text in {".", ".."} or not _SAFE_ADVISOR_ID_RE.fullmatch(text):
        return None
    return text


def _safe_advisor_profile_url(
    raw_url: Any,
    *,
    ria_profile_id: str | None,
    person_ref: str | None,
) -> str:
    candidate = str(raw_url or "").strip()
    if candidate and _SAFE_PROFILE_URL_RE.fullmatch(candidate):
        if candidate == "/marketplace":
            return candidate
        if candidate.startswith("/marketplace/ria?riaId="):
            decoded = unquote(candidate[len("/marketplace/ria?riaId=") :])
            if _safe_advisor_id(decoded) is not None:
                return candidate
        elif candidate.startswith("/people/"):
            decoded = unquote(candidate[len("/people/") :])
            if _safe_advisor_id(decoded) is not None:
                return candidate
    if ria_profile_id:
        return f"/marketplace/ria?riaId={quote(ria_profile_id, safe='')}"
    if person_ref:
        return f"/people/{quote(person_ref, safe='')}"
    return "/marketplace"


def _is_synthetic_mirror(mirror: dict[str, Any] | None) -> bool:
    if not isinstance(mirror, dict):
        return False
    if mirror.get("is_synthetic_test") is True:
        return True
    nested = mirror.get("portfolio_snapshot")
    return isinstance(nested, dict) and nested.get("is_synthetic_test") is True


def _advisor_locality_label(adv: dict[str, Any]) -> str:
    parts = [
        str(adv.get(key) or "").strip()
        for key in ("city", "state", "locality", "location")
        if str(adv.get(key) or "").strip()
    ]
    deduped = list(dict.fromkeys(parts))
    if deduped:
        return ", ".join(deduped[:2])
    if adv.get("servesVirtual") or adv.get("virtual") or adv.get("remote"):
        return "Virtual / Nationwide"
    return ""


def _advisor_call_script(
    adv: dict[str, Any],
    *,
    focus: str,
    is_synthetic: bool = False,
) -> str:
    topic = focus or "portfolio concentration, losing holdings, and a buy, hold, or sell plan"
    synthetic_clause = (
        " I am currently using a sample file for planning and will share my real brokerage statement after engagement."
        if is_synthetic
        else " I will share my scoped portfolio brief only after we agree on fit and fees."
    )
    return (
        f"Hi {adv.get('name') or 'Advisor'}, I need a fiduciary review focused on {topic}. "
        f"Before we proceed, please confirm your fiduciary duty, all-in fee schedule, and initial deliverables.{synthetic_clause}"
    )


def _fit_rationale(
    adv: dict[str, Any],
    query: str,
    specialty: str,
    *,
    persona: str = "",
    locality: str = "",
    tech_pct: float = 0.0,
    focus_ticker: str = "",
) -> str:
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
    searchable = " ".join([str(adv.get("bio") or ""), " ".join(specialties)]).lower()
    if focus_ticker and any(
        kw in searchable for kw in ("equity", "concentration", "tax", "stock", "portfolio")
    ):
        reasons.append(
            f"strong fit for reviewing {focus_ticker} concentration and tax-aware options"
        )
    elif tech_pct >= 35.0 and any(
        kw in searchable for kw in ("concentration", "equity", "tax", "rsu", "growth")
    ):
        reasons.append(f"fits a tech-heavy portfolio (~{tech_pct:.0f}% total tech including ETFs)")
    if persona:
        if any(p in persona for p in ("aggressive", "growth")) and any(
            kw in searchable for kw in ("equity", "growth", "concentration", "tax", "rsu")
        ):
            reasons.append("aligned with growth-oriented equity risk management")
        elif any(p in persona for p in ("conservative", "income", "retire")) and any(
            kw in searchable
            for kw in ("retirement", "income", "estate", "preservation", "planning")
        ):
            reasons.append("aligned with conservative capital preservation and income planning")
        elif any(p in persona for p in ("cross", "nri", "global", "intl", "india")) and any(
            kw in searchable for kw in ("cross-border", "international", "nri", "global", "tax")
        ):
            reasons.append("covers cross-border and multi-jurisdiction equity planning")
    loc_text = _advisor_locality_label(adv).lower()
    if locality and locality.lower() in loc_text:
        reasons.append(f"matches your locality ({locality})")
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
    except Exception as exc:  # noqa: BLE001
        logger.warning(
            "one.advisor.load_failed op=setup_status err=%s",
            type(exc).__name__,
        )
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
    investor_persona: str = "",
    portfolio_focus: str = "",
    locality: str = "",
) -> dict[str, Any]:
    """Search verified Financial Advisors (RIAs) ranked by persona, holdings, specialty, and locality.

    Results are pre-ranked #1..#N in canonical Finance match order; preserve this exact rank order
    in replies, recommendations, and summary tables.
    """
    owner, err = _admit_owner(tool_context)
    if err is not None or owner is None:
        return err or {"status": "blocked", "code": "ADVISOR_AUTH_REQUIRED"}
    clean_query = _clean_text(query, limit=120)
    clean_specialty = _clean_text(specialty, limit=80)
    bounded_max = max(1, min(int(max_results or 5), 15))
    try:
        state = await _load_advisors_state(owner)
    except Exception as exc:  # noqa: BLE001
        logger.warning(
            "one.advisor.load_failed op=search_verified_advisors err=%s",
            type(exc).__name__,
        )
        return {
            "status": "unavailable",
            "code": "ADVISORS_UNAVAILABLE",
            "message": "The verified advisor directory is temporarily unavailable right now.",
        }

    mirror, state_persona, state_locality = _extract_state_context(tool_context, owner)
    if mirror is None:
        from hushh_mcp.one_adk.finance_domain_toolset import _load_in_pod_financial_mirror

        loaded_mirror = await _load_in_pod_financial_mirror(tool_context, owner_id=owner)
        if isinstance(loaded_mirror, dict):
            mirror = loaded_mirror
    raw_setup = state.get("setupStatus")
    setup_meta: dict[str, Any] = raw_setup if isinstance(raw_setup, dict) else {}
    feed_persona = (
        str(
            setup_meta.get("riskProfile")
            or setup_meta.get("risk_profile")
            or setup_meta.get("investorPersona")
            or state.get("riskProfile")
            or ""
        )
        .strip()
        .lower()
    )
    explicit_persona = _clean_text(investor_persona, limit=60).lower()
    eff_persona = explicit_persona or state_persona or feed_persona
    eff_locality = _clean_text(locality, limit=80) or state_locality
    eff_focus = _clean_text(portfolio_focus, limit=80)

    tech_pct = 0.0
    equity_pct: float | None = None
    largest_weight_pct: float | None = None
    losing_count = 0
    is_synthetic = False
    if isinstance(mirror, dict):
        from hushh_mcp.one_adk.finance_domain_toolset import (
            _normalize_financial_mirror,
            compute_portfolio_analytics,
        )

        norm_mirror = _normalize_financial_mirror(mirror)
        analytics = compute_portfolio_analytics(norm_mirror)
        tech_pct = float(analytics.get("lookthrough_tech_pct") or 0.0)
        is_synthetic = _is_synthetic_mirror(mirror)
        losers_summary = analytics.get("losers_summary") or {}
        top_losses = losers_summary.get("top_losses_by_amount") or []
        losing_count = int(losers_summary.get("losing_count") or len(top_losses))
        alloc_rows = norm_mirror.get("allocation") or []
        if isinstance(alloc_rows, list):
            for alloc in alloc_rows:
                if (
                    isinstance(alloc, dict)
                    and "equit" in str(alloc.get("bucket") or alloc.get("name") or "").lower()
                ):
                    raw_pct = alloc.get("percent")
                    if raw_pct is not None:
                        try:
                            equity_pct = float(raw_pct)
                        except (TypeError, ValueError):
                            pass
                    break
        if equity_pct is None:
            total_val = float(norm_mirror.get("total_value") or 0.0)
            cash_val = float(norm_mirror.get("cash_value") or 0.0)
            if total_val > 0:
                equity_pct = max(0.0, min(100.0, ((total_val - cash_val) / total_val) * 100.0))
        raw_top_weight = analytics.get("top_weight_pct")
        if raw_top_weight is not None:
            try:
                parsed_top = float(raw_top_weight)
                if parsed_top > 0:
                    largest_weight_pct = parsed_top
            except (TypeError, ValueError):
                largest_weight_pct = None
        if largest_weight_pct is None:
            top_positions = analytics.get("top_positions") or []
            if top_positions and isinstance(top_positions[0], dict):
                raw_weight = top_positions[0].get("weight_pct")
                if raw_weight is not None:
                    try:
                        largest_weight_pct = float(raw_weight)
                    except (TypeError, ValueError):
                        largest_weight_pct = None
        if not eff_focus:
            if top_losses and isinstance(top_losses[0], dict):
                eff_focus = str(top_losses[0].get("symbol") or "").strip().upper()

    raw_advisors = [a for a in (state.get("advisors") or []) if isinstance(a, dict)]
    q_lower = clean_query.lower()
    spec_lower = clean_specialty.lower()
    loc_lower = eff_locality.lower()

    from hushh_mcp.services.advisor_review_directory import (
        normalize_advisor_persona_key,
        score_advisor_for_persona,
    )

    canonical_persona = normalize_advisor_persona_key(eff_persona)
    is_cross_border = any(
        p in eff_persona for p in ("cross", "nri", "intl", "international", "global", "india")
    )
    inferred_persona = canonical_persona
    if not explicit_persona and not is_cross_border:
        if inferred_persona is None:
            if tech_pct >= 35.0:
                inferred_persona = "growth"
            elif (equity_pct is not None and equity_pct >= 80.0) or losing_count > 0:
                inferred_persona = "careful"
            else:
                inferred_persona = "balanced"
        elif inferred_persona == "balanced" and tech_pct >= 35.0:
            inferred_persona = "growth"
    aggressive_kws = ("equity", "concentration", "rsu", "stock", "tax", "growth", "direct indexing")
    cross_border_kws = ("cross-border", "international", "nri", "global", "india", "lrs", "tax")

    def _score_advisors(
        candidates: list[dict[str, Any]], *, apply_filters: bool
    ) -> list[tuple[int, list[str], dict[str, Any]]]:
        items: list[tuple[int, list[str], dict[str, Any]]] = []
        for adv in candidates:
            loc_label = _advisor_locality_label(adv)
            searchable = " ".join(
                [
                    str(adv.get("name") or ""),
                    str(adv.get("firm") or ""),
                    str(adv.get("crd") or ""),
                    str(adv.get("secNumber") or ""),
                    str(adv.get("bio") or ""),
                    loc_label,
                    " ".join(str(s) for s in (adv.get("specialties") or [])),
                ]
            ).lower()
            spec_text = " ".join(str(s) for s in (adv.get("specialties") or [])).lower()
            if apply_filters:
                if spec_lower and spec_lower not in spec_text and spec_lower not in searchable:
                    continue
                if q_lower:
                    tokens = [tok for tok in q_lower.split() if tok]
                    if not all(tok in searchable for tok in tokens):
                        continue
            score = 0
            factors: list[str] = []
            raw_crd = str(adv.get("crd") or "").strip()
            raw_firm = str(adv.get("firm") or adv.get("firmName") or "").strip()
            if raw_crd and any(ch.isdigit() for ch in raw_crd):
                score += 20
            elif not raw_firm:
                score -= 50
            if adv.get("connected"):
                factors.append("Existing One connection")
            if adv.get("ready"):
                score += 4
            if spec_lower and spec_lower in spec_text:
                score += 22
                factors.append(f"Specialty match ({clean_specialty})")
            if q_lower and q_lower in str(adv.get("name") or "").lower():
                score += 15

            # Canonical persona scoring shared with Finance Advisor discovery (R25 parity).
            if is_cross_border:
                hits = sum(1 for kw in cross_border_kws if kw in searchable)
                if hits:
                    score += min(32, hits * 11)
                    factors.append("Cross-border / global fit")
            elif inferred_persona is not None:
                persona_pts = score_advisor_for_persona(
                    adv,
                    inferred_persona,
                    equity_pct=equity_pct,
                    largest_weight_pct=largest_weight_pct,
                    losing_count=losing_count,
                    locality=eff_locality,
                )
                score += persona_pts
                if inferred_persona == "careful" and persona_pts > 0:
                    factors.append("Careful tax, estate & downside fit")
                elif inferred_persona == "growth" and persona_pts > 0:
                    factors.append("Equity concentration & growth fit")
                elif inferred_persona == "balanced" and persona_pts > 0:
                    factors.append("Balanced retirement & rebalancing fit")
            elif tech_pct >= 35.0:
                hits = sum(1 for kw in aggressive_kws if kw in searchable)
                if hits:
                    score += min(28, hits * 9)
                    factors.append("Equity concentration & tax fit")

            if eff_focus and any(
                kw in searchable for kw in ("equity", "tax", "concentration", "portfolio")
            ):
                score += 4
                factors.append(f"Holdings review fit ({eff_focus})")

            if loc_lower:
                if loc_lower in loc_label.lower():
                    if inferred_persona is None:
                        score += 18
                    factors.append(f"Locality match ({eff_locality})")
                elif "virtual" in loc_label.lower() or "nationwide" in loc_label.lower():
                    score += 6
                    factors.append("Virtual availability")

            items.append((score, factors, adv))
        return items

    scored = _score_advisors(raw_advisors, apply_filters=True)
    filter_fallback = False
    if not scored and raw_advisors and (q_lower or spec_lower):
        # Never hide available directory advisors when an inferred specialty or
        # multi-word query does not literally match an advisor's listed tags (R25).
        scored = _score_advisors(raw_advisors, apply_filters=False)
        filter_fallback = True

    if inferred_persona == "careful":
        scored.sort(
            key=lambda item: (
                item[0],
                1 if item[2].get("ready", True) else 0,
                str(item[2].get("name") or "").lower(),
            ),
            reverse=True,
        )
    else:
        scored.sort(
            key=lambda item: (
                -item[0],
                0 if item[2].get("ready", True) else 1,
                str(item[2].get("name") or "").lower(),
            )
        )
    results: list[dict[str, Any]] = []
    for rank_idx, (_, factors, adv) in enumerate(scored[:bounded_max], start=1):
        crd = adv.get("crd")
        person_ref = _safe_advisor_id(adv.get("personRef"))
        ria_profile_id = _safe_advisor_id(adv.get("riaProfileId") or adv.get("ria_profile_id"))
        profile_url = _safe_advisor_profile_url(
            adv.get("profileUrl"),
            ria_profile_id=ria_profile_id,
            person_ref=person_ref,
        )
        locality_label = _advisor_locality_label(adv)
        focus_label = eff_focus or clean_specialty or "portfolio review"
        from hushh_mcp.services.advisor_review_directory import format_numeric_fee_summary

        fee_display = format_numeric_fee_summary(
            str(adv.get("feeStructure") or adv.get("feeSummary") or ""),
            name=str(adv.get("name") or ""),
            bio=str(adv.get("bio") or ""),
            certifications=list(adv.get("certifications") or []),
            services=list(adv.get("specialties") or []),
        )
        results.append(
            {
                "rank": rank_idx,
                "name": adv.get("name"),
                "firm": adv.get("firm"),
                "crd": crd,
                "ria_profile_id": ria_profile_id,
                "sec_number": adv.get("secNumber"),
                "verified": bool(adv.get("verified", True)),
                "specialties": list(adv.get("specialties") or []),
                "certifications": list(adv.get("certifications") or []),
                "rating": adv.get("rating"),
                "review_count": int(adv.get("reviewCount") or adv.get("review_count") or 0),
                "locality": locality_label or None,
                "fee_structure": fee_display,
                "commission_disclosure": adv.get("commissionDisclosure")
                or "Review Form ADV and FINRA BrokerCheck disclosures before engaging",
                "fit_rationale": _fit_rationale(
                    adv,
                    clean_query,
                    clean_specialty,
                    persona=eff_persona,
                    locality=eff_locality,
                    tech_pct=tech_pct,
                    focus_ticker=eff_focus,
                ),
                "ranking_factors": factors or ["Verified RIA directory match"],
                "call_script": _advisor_call_script(
                    adv, focus=focus_label, is_synthetic=is_synthetic
                ),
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
        "investor_persona": eff_persona or None,
        "locality": eff_locality or None,
        "count": len(results),
        "top_recommendation": results[0]["name"] if results else None,
        "ranking_order_note": (
            "Advisors are pre-ranked #1..#N in canonical Finance match order. "
            "Keep this exact rank order in your reply, top recommendation, and any markdown table; "
            "do not re-sort by connection status or name."
        ),
        "filter_fallback": filter_fallback,
        **(
            {
                "filter_note": (
                    "No exact specialty or keyword tag match; returning top-ranked "
                    "advisors from the One directory."
                )
            }
            if filter_fallback
            else {}
        ),
        "advisors": results,
        "regulator_verify_reminder": REGULATOR_VERIFY_REMINDER,
    }


async def prepare_advisor_review_brief(
    advisor_crd: str,
    focus_topics: str,
    tool_context: ToolContext,
    include_portfolio_summary: bool = True,
) -> dict[str, Any]:
    """Draft a grounded Advisor Review Brief with real portfolio metrics, Allow/Deny consent scope, and 6 questions.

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
            "message": "Provide the advisor's CRD number or identifier (or 'general' before choosing an advisor) to prepare a review brief.",
        }
    if not clean_topics_raw:
        return {
            "status": "invalid_argument",
            "code": "ADVISOR_TOPICS_REQUIRED",
            "message": "Provide at least one focus topic for the advisor review brief.",
        }

    topics = _split_focus_topics(clean_topics_raw, limit=10)

    is_general = clean_crd.lower() in {"general", "tbd", "unassigned", "any"}
    matched_advisor: dict[str, Any] | None = None
    if not is_general:
        try:
            state = await _load_advisors_state(owner)
            matched_advisor = _find_advisor_by_crd(list(state.get("advisors") or []), clean_crd)
        except Exception:  # noqa: BLE001
            matched_advisor = None

    advisor_name = (
        "Verified RIA (to be selected)"
        if is_general
        else str((matched_advisor or {}).get("name") or f"Advisor CRD {clean_crd}")
    )
    advisor_firm = None if is_general else (matched_advisor or {}).get("firm")
    resolved_crd = None if is_general else str((matched_advisor or {}).get("crd") or clean_crd)
    fee_structure = str(
        (matched_advisor or {}).get("feeStructure")
        or "Written fee schedule must be disclosed and approved before any payment."
    )
    commission_disclosure = str(
        (matched_advisor or {}).get("commissionDisclosure")
        or "Confirm fiduciary duty and any commission or product conflicts in Form ADV."
    )

    mirror, _, _ = _extract_state_context(tool_context, owner)
    portfolio_snapshot: dict[str, Any] | None = None
    top_loss_symbols: list[str] = []
    lookthrough_tech_pct = 0.0
    is_synthetic = False
    if include_portfolio_summary and isinstance(mirror, dict):
        from hushh_mcp.one_adk.finance_domain_toolset import (
            _normalize_financial_mirror,
            compute_portfolio_analytics,
        )

        norm = _normalize_financial_mirror(mirror)
        analytics = compute_portfolio_analytics(norm)
        is_synthetic = _is_synthetic_mirror(mirror)
        lookthrough_tech_pct = float(analytics.get("lookthrough_tech_pct") or 0.0)
        holdings_sorted = sorted(
            [row for row in (norm.get("holdings") or []) if isinstance(row, dict)],
            key=lambda h: float(h.get("market_value") or 0.0),
            reverse=True,
        )
        total_val = norm.get("total_value")
        top_5 = [
            {
                "symbol": row.get("symbol"),
                "name": row.get("name"),
                "market_value": row.get("market_value"),
                "weight_pct": round(
                    (float(row.get("market_value") or 0.0) / float(total_val)) * 100.0, 2
                )
                if isinstance(total_val, (int, float)) and total_val > 0
                else None,
                "unrealized_gain_loss": row.get("unrealized_gain_loss"),
                "unrealized_gain_loss_pct": row.get("unrealized_gain_loss_pct"),
            }
            for row in holdings_sorted[:5]
        ]
        losers_summary = analytics.get("losers_summary") or {}
        top_losses = list(losers_summary.get("top_losses_by_amount") or [])[:5]
        worst_pct_losses = list(losers_summary.get("worst_losses_by_pct") or [])[:5]
        top_loss_symbols = [
            str(row.get("symbol") or "").upper()
            for row in top_losses[:2]
            if str(row.get("symbol") or "").strip()
        ]
        portfolio_snapshot = {
            "currency": norm.get("currency") or "USD",
            "observation_date": norm.get("observation_date"),
            "is_stale_gt_30d": bool(norm.get("is_stale_gt_30d")),
            "is_synthetic_test": is_synthetic,
            "total_value": total_val,
            "cost_basis_total": analytics.get("cost_basis_total"),
            "cash_value": norm.get("cash_value"),
            "total_unrealized_gain_loss": analytics.get("total_unrealized_gain_loss"),
            "holding_count": norm.get("holding_count") or len(holdings_sorted),
            "losing_count": int(losers_summary.get("losing_count") or 0),
            "total_loss_amount": losers_summary.get("total_loss_amount"),
            "losing_portfolio_weight_pct": losers_summary.get("losing_portfolio_weight_pct"),
            "lookthrough_tech_pct": lookthrough_tech_pct,
            "single_stock_pct": analytics.get("single_stock_pct"),
            "etf_pct": analytics.get("etf_pct"),
            "top_5_holdings": top_5,
            "biggest_losses_by_amount": top_losses,
            "worst_losses_by_pct": worst_pct_losses,
            **(
                {
                    "data_note": (
                        "Figures come from an uploaded synthetic QA test file; replace with a real "
                        "brokerage statement before taking any advisory action."
                    )
                }
                if is_synthetic
                else {}
            ),
        }

    consent_scope = (
        "Scoped read-only portfolio summary for this advisor review only (no raw account credentials or trade authority)."
        if include_portfolio_summary
        else "Introductory goals and focus topics only (no portfolio holdings shared)."
    )
    consent_will_share = (
        [
            "This advisor review brief",
            "Selected holdings list with cost basis and unrealized gain/loss",
            "Sector, asset-class, and concentration split",
            "Your stated goals and focus topics",
        ]
        if include_portfolio_summary
        else [
            "This advisor review brief",
            "Your stated goals and focus topics (no portfolio holdings shared)",
        ]
    )
    consent_will_not_share = [
        "Your email, messages, personal files, or calendar",
        "Your location history or saved Wallet cards",
        "Brokerage passwords, account numbers, or trading authority",
    ]

    loss_question = (
        f"Should we hold, trim, or exit {', '.join(top_loss_symbols)} given loss size, breakeven distance, and position weight?"
        if top_loss_symbols
        else f"Which positions deserve priority review for {topics[0]}?"
    )
    concentration_question = (
        f"With estimated total tech exposure around {lookthrough_tech_pct:.0f}% (including ETFs), what single-stock and sector caps fit my goals?"
        if lookthrough_tech_pct >= 25.0
        else "What maximum single-stock weight and asset-class mix fit my risk tolerance and timeline?"
    )
    questions = [
        "Are you acting as a fiduciary at all times for this engagement?",
        "What is the total all-in fee structure (flat, hourly, or AUM) and are any commissions involved?",
        "What exact deliverables and timeline are included in the initial review?",
        loss_question,
        concentration_question,
        "How should we sequence any rebalancing or tax-loss harvesting to minimize unnecessary capital gains tax?",
    ]
    call_script = _advisor_call_script(
        matched_advisor or {"name": advisor_name},
        focus=", ".join(topics[:3]),
        is_synthetic=is_synthetic,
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
            "ria_profile_id": None
            if is_general
            else _safe_advisor_id(
                (matched_advisor or {}).get("riaProfileId")
                or (matched_advisor or {}).get("ria_profile_id")
            ),
            "sec_number": None if is_general else (matched_advisor or {}).get("secNumber"),
            "person_ref": None
            if is_general
            else _safe_advisor_id((matched_advisor or {}).get("personRef")),
            "profile_url": None
            if is_general
            else _safe_advisor_profile_url(
                (matched_advisor or {}).get("profileUrl"),
                ria_profile_id=_safe_advisor_id(
                    (matched_advisor or {}).get("riaProfileId")
                    or (matched_advisor or {}).get("ria_profile_id")
                ),
                person_ref=_safe_advisor_id((matched_advisor or {}).get("personRef")),
            ),
            "regulator_verify_url": _regulator_url(resolved_crd),
            "fee_structure": fee_structure,
            "commission_disclosure": commission_disclosure,
        },
        "brief": {
            "focus_topics": topics,
            "include_portfolio_summary": bool(include_portfolio_summary),
            "portfolio_snapshot": portfolio_snapshot,
            "consent_scope_plain_english": consent_scope,
            "consent_will_share": consent_will_share,
            "consent_will_not_share": consent_will_not_share,
            "access_terms": "Read-only access for 7 days, revocable at any time.",
            "fee_confirmation_terms": (
                "No payment is collected now. Any consultation or advisory fee must be "
                "presented in writing and explicitly confirmed by you before payment."
            ),
            "questions_to_confirm": questions,
            "call_script": call_script,
        },
        "regulator_verify_reminder": REGULATOR_VERIFY_REMINDER,
        "next_step": (
            "Review this brief. Nothing has been shared yet. Choose a verified advisor via "
            "search_verified_advisors or call propose_advisor_enquiry_or_booking to stage "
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
    person_ref = _safe_advisor_id((matched_advisor or {}).get("personRef"))
    ria_profile_id = _safe_advisor_id(
        (matched_advisor or {}).get("riaProfileId") or (matched_advisor or {}).get("ria_profile_id")
    )
    resolved_profile_url = _safe_advisor_profile_url(
        (matched_advisor or {}).get("profileUrl"),
        ria_profile_id=ria_profile_id,
        person_ref=person_ref,
    )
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
            "advisorRiaId": ria_profile_id,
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
        "advisor_ria_id": ria_profile_id,
        "profile_url": resolved_profile_url,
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
            "No data is shared and no fee is charged until you tap or reply yes."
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
