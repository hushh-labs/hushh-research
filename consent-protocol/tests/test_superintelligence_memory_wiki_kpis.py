# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Pytest suite for the hussh Superintelligence Core 5-KPI Memory & Personal Wiki Evaluator.

Quantitative gates verified (100% deterministic, synthetic=True, 0 PII):
- KPI 1: 4-Core-File & Wiki Preference Routing Accuracy (100% across 30 cases, 0% secret leak)
- KPI 2: 34-Prompt Multi-Turn Recall, Update, Tea->Coffee Supersession, [[wpg_*]] & Locked Parity
- KPI 3: 0% Forgotten-Fact Resurrection & Wave 58 R1 Body-Only Deletion-Guard Safety
- KPI 4: 100% Zero-Loss Migration Conservation across all 4 owner migration states
- KPI 5: Tier 0 Prefix-Cache Byte-Identical Stability & <= 2,000-Token Budget at 64 Deep Pages
"""

from __future__ import annotations

import ast
from pathlib import Path
from types import SimpleNamespace

import jsonschema
import pytest
from google.adk.events import Event
from google.adk.sessions import Session
from google.genai import types as genai_types

from hushh_mcp.one_adk import chat_memory, rolling_horizon
from hushh_mcp.one_adk.owner_style import OwnerStyleError, validate_owner_style
from hushh_mcp.services import pod_memory_document
from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog
from scripts.synthetic_profiles.generator import canonical_json, generate, load_schema
from scripts.synthetic_profiles.heroes import HERO_SEEDS
from scripts.synthetic_profiles.memory_superintelligence_eval import (
    MEMORY_INDEX_MAX_CHARS,
    MEMORY_INDEX_MAX_TOKENS,
    ROUTE_TARGETS,
    build_kpi1_routing_cases,
    build_synthetic_evaluation_cohort,
    evaluate_kpi1_preference_routing,
    evaluate_kpi2_multiturn_battery,
    evaluate_kpi3_forget_and_r1_guard,
    evaluate_kpi4_migration_conservation,
    evaluate_kpi5_prefix_cache_and_budget,
    extract_wiki_body_for_deletion_guard,
    run_all_superintelligence_memory_kpis,
    verify_canonical_wiki_markdown,
    verify_state_conservation,
    verify_zero_pii_cohort,
)


def test_synthetic_cohort_is_deterministic_schema_valid_and_zero_pii() -> None:
    cohort = build_synthetic_evaluation_cohort()
    assert len(cohort) == 8

    hero_seeds = [entry["seed"] for entry in HERO_SEEDS]
    assert [p["seed"] for p in cohort[:4]] == hero_seeds

    validator = jsonschema.Draft202012Validator(load_schema())
    for profile in cohort:
        assert profile["synthetic"] is True
        assert not list(validator.iter_errors(profile))
        assert canonical_json(generate(profile["seed"])) == canonical_json(profile)

    # Negative control: non-synthetic email or real phone prefix is rejected immediately.
    tampered_email = {
        **cohort[0],
        "identity": {**cohort[0]["identity"], "email": "real.person@gmail.com"},
    }
    with pytest.raises(ValueError, match="Non-synthetic email"):
        verify_zero_pii_cohort([tampered_email])

    tampered_phone = {
        **cohort[0],
        "identity": {**cohort[0]["identity"], "phone_anchor": "+14155550100"},
    }
    with pytest.raises(ValueError, match="Non-synthetic phone"):
        verify_zero_pii_cohort([tampered_phone])


@pytest.mark.asyncio
async def test_kpi1_four_core_file_and_wiki_preference_routing_hits_100_pct() -> None:
    cohort = build_synthetic_evaluation_cohort()
    cases = build_kpi1_routing_cases(cohort)
    assert len(cases) == 30
    assert {c.expected_target for c in cases} == ROUTE_TARGETS

    report = await evaluate_kpi1_preference_routing(cohort)
    assert report["passed"] is True
    assert report["total_cases"] >= 24
    assert report["correct_cases"] == report["total_cases"]
    assert report["accuracy"] == 1.0
    assert report["style_settings_sync_rate"] == 1.0
    assert report["wiki_canonical_structure_rate"] == 1.0
    assert report["memory_pointer_count"] == 5
    assert report["secret_plaintext_leak_count"] == 0
    assert report["secret_plaintext_leak_rate"] == 0.0


def test_kpi1_negative_controls_reject_missing_wiki_sections_and_unknown_style_keys() -> None:
    valid_md = (
        "---\n"
        "page_id: wpg_00000000000000aa\n"
        "revision: 1\n"
        'title: "Preferences: Beverages"\n'
        "folder: preferences\n"
        "status_as_of: 2026-12-20\n"
        "updated_at: 1767225600000\n"
        "---\n\n"
        "# Preferences: Beverages\n\n"
        "Status as of 2026-12-20\n\n"
        "## TL;DR\n\n"
        "Pour-over coffee at 07:00.\n\n"
        "## Claims\n\n"
        "- [wcl_00000000000000bb] (active, confidence=0.98) Pour-over coffee at 07:00. "
        "(sources: wsr_00000000000000cc)\n\n"
        "## Relations\n\n"
        "- part_of: [[wpg_0000000000000001]]\n\n"
        "## Sources\n\n"
        "- wsr_00000000000000cc\n"
    )
    assert verify_canonical_wiki_markdown(valid_md)["all_valid"] is True

    # Negative controls: dropping Relations, Sources, Claims, or YAML frontmatter must fail
    no_relations = valid_md.split("## Relations")[0] + "## Sources\n\n- wsr_00000000000000cc\n"
    assert verify_canonical_wiki_markdown(no_relations)["relations_wpg"] is False
    assert verify_canonical_wiki_markdown(no_relations)["all_valid"] is False

    no_sources = valid_md.split("## Sources")[0]
    assert verify_canonical_wiki_markdown(no_sources)["sources_wsr"] is False
    assert verify_canonical_wiki_markdown(no_sources)["all_valid"] is False

    wrong_folder = valid_md.replace("folder: preferences", "folder: notes")
    assert verify_canonical_wiki_markdown(wrong_folder)["yaml_frontmatter"] is False
    assert verify_canonical_wiki_markdown(wrong_folder)["all_valid"] is False

    with pytest.raises(OwnerStyleError):
        validate_owner_style({"tone": "executive", "escalate_permissions": True})


@pytest.mark.asyncio
async def test_kpi2_34_prompt_multiturn_recall_supersession_relations_and_locked_parity() -> None:
    report = await evaluate_kpi2_multiturn_battery()
    assert report["passed"] is True
    assert report["total_prompts"] == 34
    assert report["passed_prompts"] == 34
    assert report["pass_rate"] == 1.0
    assert report["failed_prompts"] == []

    breakdown = report["category_breakdown"]
    assert breakdown["exact_recall"] == {"total": 12, "passed": 12}
    assert breakdown["supersession"] == {"total": 8, "passed": 8}
    assert breakdown["relation_traversal"] == {"total": 7, "passed": 7}
    assert breakdown["locked_vault_parity"] == {"total": 7, "passed": 7}


@pytest.mark.asyncio
async def test_kpi3_zero_forgotten_fact_resurrection_and_wave58_r1_body_only_guard() -> None:
    report = await evaluate_kpi3_forget_and_r1_guard()
    assert report["passed"] is True
    assert report["forgotten_probes_total"] == 12
    assert report["resurrected_count"] == 0
    assert report["resurrection_rate"] == 0.0
    assert report["r1_header_mutation_cases"] == 5
    assert report["r1_false_positive_token_count"] == 0
    assert report["r1_negative_control_naive_yaml_fires"] is True
    assert report["r1_true_positive_body_delete_fires"] is True


@pytest.mark.asyncio
async def test_kpi3_stm_and_rolling_horizon_suppress_deleted_facts_after_pod_restart(
    tmp_path: Path,
) -> None:
    pod_memory_document.clear_deletion_fence_cache()
    try:
        log = PodCommitLog(LocalObjectStore(str(tmp_path)), b"s" * 32, owner_id="hid_synth_3")
        doc_v1 = (
            "<!-- PAGE: memory | updated: 2026-12-20 -->\n# memory.md\n"
            "- Allergic to hazelnut praline\n"
            "- Reviews family budget on Sundays\n\n"
            "<!-- PAGE: identity -->\n# identity.md\n\n"
            "<!-- PAGE: soul -->\n# soul.md\n"
        )
        doc_v2 = (
            "<!-- PAGE: memory | updated: 2026-12-21 -->\n# memory.md\n"
            "- Reviews family budget on Sundays\n\n"
            "<!-- PAGE: identity -->\n# identity.md\n\n"
            "<!-- PAGE: soul -->\n# soul.md\n"
        )
        await pod_memory_document.write_memory_document(
            log,
            hushh_id="hid_synth_3",
            owner_user_id="synth_owner_3",
            markdown=doc_v1,
            updated_at="2026-12-20T09:00:00Z",
        )

        ev_deleted = Event(
            id="ev_del",
            invocation_id="inv_1",
            author="user",
            content=genai_types.Content(
                role="user",
                parts=[genai_types.Part.from_text(text="I am allergic to hazelnut praline")],
            ),
        )
        ev_kept = Event(
            id="ev_keep",
            invocation_id="inv_2",
            author="user",
            content=genai_types.Content(
                role="user",
                parts=[genai_types.Part.from_text(text="I review our family budget on Sundays")],
            ),
        )
        stale_ckpt = {
            "version": 1,
            "cutoff": "ev_del",
            "prefixDigest": chat_memory.prefix_digest([ev_deleted]),
            "consentDigest": chat_memory._consent_digest({}, [ev_deleted]),
            "summary": "Owner is allergic to hazelnut praline.",
        }
        session = Session(
            id="chat_kpi3",
            app_name="hussh_one",
            user_id="synth_owner_3",
            events=[ev_deleted, ev_kept],
            state={
                chat_memory.CHECKPOINT_KEY: stale_ckpt,
                rolling_horizon.ROLLING_THREAD_DIGEST_STATE_KEY: "- Allergic to hazelnut praline",
            },
        )
        assert chat_memory.checkpoint_prefix(session, stale_ckpt) is not None

        await pod_memory_document.write_memory_document(
            log,
            hushh_id="hid_synth_3",
            owner_user_id="synth_owner_3",
            markdown=doc_v2,
            updated_at="2026-12-20T10:00:00Z",
        )
        pod_memory_document.clear_deletion_fence_cache()
        reloaded = await pod_memory_document.load_memory_deletion_fence(
            log,
            hushh_id="hid_synth_3",
            owner_user_id="synth_owner_3",
        )
        assert reloaded.matches_text("hazelnut praline allergy")
        assert chat_memory.checkpoint_prefix(session, stale_ckpt) is None

        contents = [
            genai_types.Content(
                role="user",
                parts=[
                    genai_types.Part.from_text(
                        text="I am allergic to hazelnut praline" if i == 0 else f"Safe turn {i}"
                    )
                ],
            )
            for i in range(28)
        ]
        llm_req = SimpleNamespace(contents=contents)
        rolling_horizon.compact_horizon_before_model(
            SimpleNamespace(state=dict(session.state), session=session),
            llm_req,
        )
        flattened = " ".join(p.text or "" for c in llm_req.contents for p in (c.parts or []))
        assert "hazelnut" not in flattened.lower()
        assert "Safe turn 1" in flattened

        # Verify extract_wiki_body_for_deletion_guard strips YAML header lines cleanly
        body_text = extract_wiki_body_for_deletion_guard(
            "---\npage_id: wpg_0000000000000001\nupdated_at: 123\n---\n\n# Title\n\n"
            "Status as of 2026-12-20\n\n- Real body claim\n"
        )
        assert "updated_at" not in body_text
        assert "Status as of" not in body_text
        assert "- Real body claim" in body_text
    finally:
        pod_memory_document.clear_deletion_fence_cache()


@pytest.mark.asyncio
async def test_kpi4_zero_loss_migration_conservation_across_all_four_owner_states() -> None:
    report = await evaluate_kpi4_migration_conservation()
    assert report["passed"] is True
    assert set(report["states_tested"]) == {
        "classic_v1",
        "memory_v2",
        "wiki_v1",
        "mixed_v1_v2_wiki_with_tombstones",
    }
    assert report["overall_conservation_rate"] == 1.0
    assert report["overall_resurrection_rate"] == 0.0
    assert report["total_resurrected_items"] == 0
    for state_name, state_res in report["state_reports"].items():
        assert state_res["conservation_rate"] == 1.0, f"{state_name} lost facts: {state_res}"
        assert state_res["resurrection_rate"] == 0.0, f"{state_name} resurrected: {state_res}"
        assert state_res["final_state"] == "wiki_primary"


def test_kpi4_negative_controls_detect_dropped_claim_or_resurrected_tombstone() -> None:
    settled_pages = [
        {
            "page_id": "wpg_0000000000000001",
            "claims": [
                {
                    "claim_id": "wcl_0000000000000001",
                    "statement": "Prefers regional rail over short flights.",
                    "status": "active",
                },
                {
                    "claim_id": "wcl_0000000000000002",
                    "statement": "Forgotten club membership.",
                    "status": "active",
                },
            ],
        }
    ]
    failed_check = verify_state_conservation(
        expected_non_deleted_statements=[
            "Prefers regional rail over short flights.",
            "Dropped non-deleted household budget rule.",
        ],
        forbidden_deleted_statements=["Forgotten club membership."],
        settled_pages=settled_pages,
        tombstone_claim_ids={"wcl_0000000000000002"},
    )
    assert failed_check["conservation_rate"] == 0.5
    assert failed_check["missing_statements"] == ["Dropped non-deleted household budget rule."]
    assert failed_check["resurrected_count"] == 2
    assert failed_check["resurrection_rate"] == 1.0


@pytest.mark.asyncio
async def test_kpi5_tier0_prefix_cache_byte_stability_and_token_budget_at_64_pages() -> None:
    report = await evaluate_kpi5_prefix_cache_and_budget(deep_page_count=64)
    assert report["passed"] is True
    assert report["deep_wiki_page_count"] == 64
    assert report["deep_wiki_total_chars"] > 96_000
    assert report["memory_md_index_chars"] <= MEMORY_INDEX_MAX_CHARS
    assert report["memory_md_index_tokens"] <= MEMORY_INDEX_MAX_TOKENS
    assert report["hot_digest_chars"] <= 8_000
    assert report["hot_digest_tokens"] <= MEMORY_INDEX_MAX_TOKENS
    assert report["deep_tail_page_recall_ok"] is True
    assert report["unique_typed_tier0_sha256_count"] == 1
    assert report["unique_voice_tier0_sha256_count"] == 1
    assert report["unique_split_clock_context_sha256_count"] == 1
    assert report["tier0_private_leak_count"] == 0


@pytest.mark.asyncio
async def test_unified_5_kpi_scorecard_and_runtime_import_isolation() -> None:
    scorecard = await run_all_superintelligence_memory_kpis()
    assert scorecard["all_passed"] is True
    assert scorecard["synthetic_only"] is True
    assert scorecard["pii_count"] == 0
    assert scorecard["cohort_size"] == 8
    assert len(scorecard["kpis"]) == 5

    # Runtime pod and hub packages must never import evaluation harnesses.
    backend_root = Path(__file__).resolve().parents[1]
    for package_dir in (backend_root / "hushh_mcp", backend_root / "api"):
        for py_file in package_dir.rglob("*.py"):
            source = py_file.read_text(encoding="utf-8")
            if "memory_superintelligence_eval" not in source:
                continue
            tree = ast.parse(source, filename=str(py_file))
            for node in ast.walk(tree):
                if isinstance(node, ast.Import):
                    for alias in node.names:
                        assert "memory_superintelligence_eval" not in alias.name
                elif isinstance(node, ast.ImportFrom) and node.module:
                    assert "memory_superintelligence_eval" not in node.module
