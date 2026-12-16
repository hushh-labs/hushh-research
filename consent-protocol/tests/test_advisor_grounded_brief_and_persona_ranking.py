"""Wave 3 tests: Grounded Advisor Review Brief, Allow/Deny consent scope, and multi-factor RIA ranking."""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

import pytest

from hushh_mcp.one_adk import advisor_tools
from hushh_mcp.one_adk import native_chat_output as nco
from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
from hushh_mcp.one_adk.native_portfolio_context import STATE_IN_POD_PORTFOLIO_MIRROR
from hushh_mcp.one_adk.state_keys import STATE_USER_ID


class _StaticAdvisorsPort:
    def __init__(self, advisors: list[dict]) -> None:
        self._advisors = advisors

    async def read_advisors(self, owner_id: str) -> dict:
        assert owner_id == "owner-ria"
        return {
            "setupStatus": {
                "hasActiveAdvisor": False,
                "directoryAdvisorCount": len(self._advisors),
            },
            "advisors": self._advisors,
            "activeRequests": [],
        }


SAMPLE_ADVISORS = [
    {
        "name": "Maya Patel, CFA",
        "firm": "Silicon Equity Tax Advisory",
        "crd": "6543210",
        "secNumber": "801-123456",
        "verified": True,
        "ready": True,
        "connected": False,
        "city": "San Francisco",
        "state": "CA",
        "specialties": ["Equity Concentration", "RSU & Stock Tax Planning", "Growth Portfolios"],
        "feeStructure": "Fee-only: 0.75% AUM or $3,500 flat plan",
        "commissionDisclosure": "Fee-only fiduciary; zero product commissions.",
        "bio": "Specializes in concentrated mega-cap tech equity and direct indexing tax optimization.",
    },
    {
        "name": "Arthur Vance, CFP",
        "firm": "Harbor Retirement & Income Planners",
        "crd": "7788990",
        "secNumber": "801-778899",
        "verified": True,
        "ready": True,
        "connected": False,
        "city": "Boston",
        "state": "MA",
        "specialties": ["Retirement Planning", "Fixed Income", "Estate & Capital Preservation"],
        "feeStructure": "Flat fee: $2,400/year",
        "commissionDisclosure": "Fee-only fiduciary; zero commissions.",
        "bio": "Conservative income and retirement drawdown planning for long-horizon families.",
    },
    {
        "name": "Rohan Kapoor, RIA",
        "firm": "BridgeGlobal Cross-Border Wealth",
        "crd": "9911223",
        "secNumber": "801-991122",
        "verified": True,
        "ready": True,
        "connected": False,
        "servesVirtual": True,
        "specialties": ["Cross-Border US/India Tax", "International Equities", "NRI LRS Advisory"],
        "feeStructure": "Fee-only: $2,000 flat cross-border review",
        "commissionDisclosure": "Fee-only fiduciary; zero product commissions.",
        "bio": "Global and NRI cross-border US equities, LRS, and dual-tax compliance.",
    },
]


def _ctx(extra_state: dict | None = None) -> SimpleNamespace:
    state = {
        STATE_EXECUTION_SURFACE: "typed_chat",
        STATE_USER_ID: "owner-ria",
        **(extra_state or {}),
    }
    return SimpleNamespace(user_id="owner-ria", state=state)


@pytest.mark.asyncio
async def test_search_verified_advisors_ranks_differently_by_persona_and_locality() -> None:
    port = _StaticAdvisorsPort(SAMPLE_ADVISORS)
    with advisor_tools.pod_advisor_scope(advisors_port=port):
        aggressive = await advisor_tools.search_verified_advisors(
            _ctx(), investor_persona="aggressive", locality="San Francisco"
        )
        conservative = await advisor_tools.search_verified_advisors(
            _ctx(), investor_persona="conservative", locality="Boston"
        )
        cross_border = await advisor_tools.search_verified_advisors(
            _ctx(), investor_persona="cross-border"
        )

    assert aggressive["advisors"][0]["name"] == "Maya Patel, CFA"
    assert conservative["advisors"][0]["name"] == "Arthur Vance, CFP"
    assert cross_border["advisors"][0]["name"] == "Rohan Kapoor, RIA"
    assert aggressive["advisors"][0]["locality"] == "San Francisco, CA"
    assert "fiduciary" in aggressive["advisors"][0]["call_script"].lower()
    assert len(aggressive["advisors"][0]["ranking_factors"]) >= 1


@pytest.mark.asyncio
async def test_prepare_advisor_review_brief_is_grounded_and_projects_inline_card(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("ONE_FINANCE_CHAT_SEMANTIC_BRAIN", "true")
    mirror = {
        "currency": "USD",
        "observation_date": "2026-10-31",
        "is_stale_gt_30d": True,
        "is_synthetic_test": True,
        "total_value": 910_356.12,
        "cash_value": 41_379.82,
        "holdings": [
            {
                "symbol": "GOOGL",
                "name": "Alphabet Class A",
                "market_value": 44_509.50,
                "cost_basis": 30_539.25,
                "unrealized_gain_loss": 13_970.25,
                "unrealized_gain_loss_pct": 45.75,
            },
            {
                "symbol": "LLY",
                "name": "Eli Lilly",
                "market_value": 30_185.37,
                "cost_basis": 37_827.36,
                "unrealized_gain_loss": -7_641.99,
                "unrealized_gain_loss_pct": -20.20,
            },
            {
                "symbol": "META",
                "name": "Meta Platforms",
                "market_value": 34_351.00,
                "cost_basis": 41_601.00,
                "unrealized_gain_loss": -7_250.00,
                "unrealized_gain_loss_pct": -17.43,
            },
            {
                "symbol": "XOM",
                "name": "Exxon Mobil",
                "market_value": 12_000.00,
                "cost_basis": 15_275.00,
                "unrealized_gain_loss": -3_275.00,
                "unrealized_gain_loss_pct": -21.44,
            },
        ],
    }
    ctx = _ctx({STATE_IN_POD_PORTFOLIO_MIRROR: mirror})

    port = _StaticAdvisorsPort(SAMPLE_ADVISORS)
    with advisor_tools.pod_advisor_scope(advisors_port=port):
        brief = await advisor_tools.prepare_advisor_review_brief(
            "general",
            "losing holdings, META and LLY hold or trim plan",
            ctx,
            include_portfolio_summary=True,
        )

    assert brief["status"] == "draft_ready"
    assert brief["shared_silently"] is False
    assert brief["consent_required_before_sharing"] is True
    assert brief["fee_confirmation_before_payment"] is True

    snap = brief["brief"]["portfolio_snapshot"]
    assert snap["total_value"] == 910_356.12
    assert snap["losing_count"] == 3
    assert snap["biggest_losses_by_amount"][0]["symbol"] == "LLY"
    assert snap["worst_losses_by_pct"][0]["symbol"] == "XOM"
    assert "synthetic QA test file" in snap["data_note"]

    # Explicit Allow/Deny consent boundaries & 6 tailored advisor questions.
    assert len(brief["brief"]["consent_will_share"]) >= 3
    assert len(brief["brief"]["consent_will_not_share"]) >= 3
    assert "7 days" in brief["brief"]["access_terms"].lower()
    assert "revocable" in brief["brief"]["access_terms"].lower()
    assert len(brief["brief"]["questions_to_confirm"]) == 6
    assert "LLY" in brief["brief"]["questions_to_confirm"][3]
    assert brief["brief"]["call_script"]

    # Auto-projected A2UI card is Advisor Review Brief (not empty share card) without injected follow-ups.
    surfaces = nco.project_post_tool_a2ui_surfaces("prepare_advisor_review_brief", brief)
    assert len(surfaces) == 1
    dm = surfaces[0]["createSurface"]["dataModel"]
    assert dm["surfaceKind"] == "advisor_review_brief"
    assert dm["sharedSilently"] is False
    assert "suggestedFollowUps" not in dm


@pytest.mark.asyncio
async def test_pod_advisor_projection_preserves_locality_and_canonical_profile_routes(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Locality and riaProfileId survive project_advisors_state and never emit 404 routes."""
    from hushh_mcp.services.pod_data_door import project_advisors_state

    projected = project_advisors_state(
        {
            "setupStatus": {"ready": True},
            "advisors": [
                {
                    "personRef": "person_ria_01",
                    "riaProfileId": "ria_uuid_42",
                    "name": "Elena Vance, CFA",
                    "firm": "Vance Fiduciary",
                    "crd": "7413463",
                    "locality": "San Francisco, CA",
                    "specialties": ["Equity Concentration"],
                    "feeStructure": "Flat annual fee",
                    "ready": True,
                    "connected": False,
                }
            ],
            "activeRequests": [],
        }
    )
    adv_row = projected["advisors"][0]
    assert adv_row["locality"] == "San Francisco, CA"
    assert adv_row["riaProfileId"] == "ria_uuid_42"

    async def fake_load_advisors(_owner: str) -> dict[str, Any]:
        return projected

    monkeypatch.setattr(advisor_tools, "_load_advisors_state", fake_load_advisors)
    ctx = _ctx()

    search_out = await advisor_tools.search_verified_advisors(
        query="concentration",
        tool_context=ctx,
        locality="San Francisco",
    )
    assert search_out["advisors"][0]["locality"] == "San Francisco, CA"
    assert search_out["advisors"][0]["ria_profile_id"] == "ria_uuid_42"
    assert search_out["advisors"][0]["profile_url"] == "/marketplace/ria?riaId=ria_uuid_42"

    proposal = await advisor_tools.propose_advisor_enquiry_or_booking(
        advisor_crd="7413463",
        action_kind="enquiry",
        message="Please review my concentrated tech holdings and tax plan.",
        tool_context=ctx,
    )
    assert proposal["status"] == "confirmation_required"
    assert proposal["advisor_ria_id"] == "ria_uuid_42"
    assert proposal["profile_url"] == "/marketplace/ria?riaId=ria_uuid_42"
    assert proposal["directive"]["payload"]["advisorRiaId"] == "ria_uuid_42"
    assert "/one/finance/advisors" not in str(proposal["profile_url"])


@pytest.mark.asyncio
async def test_finance_domain_toolset_search_verified_advisors_holding_loss_and_conservative_on_tech_book() -> (
    None
):
    """holding_loss='LLY' returns ranked advisors (never 0) and conservative outranks aggressive even with >=35% tech."""
    from hushh_mcp.one_adk import finance_domain_toolset as fdt

    tech_heavy_mirror = {
        "currency": "USD",
        "observation_date": "2026-12-01",
        "portfolio_snapshot": {"is_synthetic_test": True},
        "total_value": 100_000.0,
        "cash_value": 5_000.0,
        "holdings": [
            {
                "symbol": "NVDA",
                "name": "NVIDIA",
                "market_value": 50_000.0,
                "cost_basis": 30_000.0,
                "unrealized_gain_loss": 20_000.0,
                "unrealized_gain_loss_pct": 66.67,
            },
            {
                "symbol": "LLY",
                "name": "Eli Lilly",
                "market_value": 45_000.0,
                "cost_basis": 55_000.0,
                "unrealized_gain_loss": -10_000.0,
                "unrealized_gain_loss_pct": -18.18,
            },
        ],
    }
    advisors_with_missing_loc = [
        *SAMPLE_ADVISORS,
        {
            "name": "Jordan Lee, CFP",
            "firm": "Plain Fiduciary",
            "crd": "5551112",
            "verified": True,
            "ready": True,
            "connected": False,
            "specialties": ["Tax Planning"],
            "bio": "Fiduciary planning.",
        },
    ]
    ctx = _ctx(
        {
            STATE_IN_POD_PORTFOLIO_MIRROR: tech_heavy_mirror,
            "temp:one_authenticated_pod_owner": "owner-ria",
        }
    )
    port = _StaticAdvisorsPort(advisors_with_missing_loc)
    with advisor_tools.pod_advisor_scope(advisors_port=port):
        # 1. FinanceDomainToolset.search_verified_advisors(holding_loss="LLY") returns ranked matches (not 0!).
        loss_search = await fdt.search_verified_advisors(ctx, holding_loss="LLY")
        assert loss_search["status"] == "ok"
        assert len(loss_search["advisors"]) >= 3
        assert loss_search["holding_loss_context"] == "LLY"
        # Nested PodPkmStore portfolio_snapshot.is_synthetic_test is detected cleanly.
        assert "sample file" in loss_search["advisors"][0]["call_script"].lower()

        # Missing location does NOT fabricate "Virtual / ...".
        jordan = next(a for a in loss_search["advisors"] if a["crd"] == "5551112")
        assert jordan["locality"] is None

        # 2. Explicit conservative persona outranks aggressive advisor EVEN with 50% tech concentration.
        cons = await advisor_tools.search_verified_advisors(ctx, investor_persona="conservative")
        assert cons["advisors"][0]["name"] == "Arthur Vance, CFP"

        # 3. Nested portfolio_snapshot.is_synthetic_test triggers synthetic note in prepare_advisor_review_brief.
        brief = await advisor_tools.prepare_advisor_review_brief(
            "general", "LLY loss review", ctx, include_portfolio_summary=True
        )
        assert brief["brief"]["portfolio_snapshot"]["is_synthetic_test"] is True
        assert "synthetic qa test file" in brief["brief"]["portfolio_snapshot"]["data_note"].lower()


def test_pod_data_door_validates_and_url_encodes_ria_profile_id_and_rejects_bad_profile_url() -> (
    None
):
    from hushh_mcp.services.pod_data_door import project_advisors_state

    projected = project_advisors_state(
        {
            "setupStatus": {"ready": True},
            "advisors": [
                {
                    "personRef": "person:01",
                    "riaProfileId": "ria:uuid.1",
                    "name": "Safe Advisor",
                    "profileUrl": "https://evil.example/phish",
                },
                {
                    "personRef": "person_02",
                    "riaProfileId": "bad&injected=1",
                    "name": "Injected ID Advisor",
                    "profileUrl": "//evil.example/x",
                },
            ],
            "activeRequests": [],
        }
    )
    first, second = projected["advisors"]
    assert first["riaProfileId"] == "ria:uuid.1"
    assert first["profileUrl"] == "/marketplace/ria?riaId=ria%3Auuid.1"
    assert second["riaProfileId"] is None
    assert second["profileUrl"] == "/people/person_02"


@pytest.mark.asyncio
async def test_advisor_ids_reject_dot_traversal_and_propose_sanitizes_profile_url(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Both advisor_tools and pod_data_door reject '.' / '..' traversal and sanitize proposal URLs."""
    from hushh_mcp.services.pod_data_door import (
        _safe_advisor_identifier,
        project_advisors_state,
    )

    for bad_id in (".", "..", "../etc", "a/b", "bad&x=1"):
        assert advisor_tools._safe_advisor_id(bad_id) is None
        assert _safe_advisor_identifier(bad_id) is None

    projected = project_advisors_state(
        {
            "setupStatus": {"ready": True},
            "advisors": [
                {
                    "personRef": "..",
                    "riaProfileId": ".",
                    "name": "Traversal Advisor",
                    "profileUrl": "/people/%2e%2e",
                },
                {
                    "personRef": "safe_person",
                    "riaProfileId": "..",
                    "name": "Partial Traversal Advisor",
                    "profileUrl": "/people/..",
                },
            ],
            "activeRequests": [],
        }
    )
    assert projected["advisors"][0]["personRef"] is None
    assert projected["advisors"][0]["riaProfileId"] is None
    assert projected["advisors"][0]["profileUrl"] == "/marketplace"
    assert projected["advisors"][1]["personRef"] == "safe_person"
    assert projected["advisors"][1]["riaProfileId"] is None
    assert projected["advisors"][1]["profileUrl"] == "/people/safe_person"

    # propose_advisor_enquiry_or_booking also sanitizes untrusted advisor fields directly.
    async def malicious_state(_owner: str) -> dict[str, Any]:
        return {
            "advisors": [
                {
                    "name": "Untrusted Feed Advisor",
                    "crd": "9990001",
                    "personRef": "..",
                    "riaProfileId": "bad&injected=1",
                    "profileUrl": "https://evil.example/phish",
                }
            ]
        }

    monkeypatch.setattr(advisor_tools, "_load_advisors_state", malicious_state)
    proposal = await advisor_tools.propose_advisor_enquiry_or_booking(
        advisor_crd="9990001",
        action_kind="enquiry",
        message="Please review my holdings.",
        tool_context=_ctx(),
    )
    assert proposal["status"] == "confirmation_required"
    assert proposal["advisor_ria_id"] is None
    assert proposal["directive"]["payload"]["advisorPersonRef"] is None
    assert proposal["directive"]["payload"]["advisorRiaId"] is None
    assert proposal["profile_url"] == "/marketplace"
