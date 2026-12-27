# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""First-principles architecture ratchets for Core Files parity and One ADK semantic boundaries.

Enforces:
- Ratchet B: Exact 4-Core-Files parity ({memory.md, identity.md, soul.md, style.md})
  across backend `core_files_tools.py` and frontend `agent-core-markdown-files.ts`.
- Ratchet C: Monotonic `re.compile` ratchet across `consent-protocol/hushh_mcp/one_adk/*.py`
  citing `consent-protocol/docs/reference/backend-semantic-boundary.md`, preventing new
  host-side regex classifiers from bypassing ADK `SKILL.md` playbooks.
"""

from __future__ import annotations

import ast
import re
from pathlib import Path

from hushh_mcp.one_adk.core_files_tools import (
    _CANONICAL_CORE_FILES,
    _EDITABLE_CORE_FILES,
)

CONSENT_PROTOCOL_ROOT = Path(__file__).resolve().parents[1]
REPO_ROOT = CONSENT_PROTOCOL_ROOT.parent
ONE_ADK_DIR = CONSENT_PROTOCOL_ROOT / "hushh_mcp" / "one_adk"
SEMANTIC_BOUNDARY_DOC = "consent-protocol/docs/reference/backend-semantic-boundary.md"
ADK_SKILLS_DIR = "consent-protocol/hushh_mcp/agents/one/skills/"

EXPECTED_CORE_FILES: frozenset[str] = frozenset({"memory.md", "identity.md", "soul.md", "style.md"})
EXPECTED_CORE_KEYS: frozenset[str] = frozenset(
    {
        "memory",
        "memory.md",
        "identity",
        "identity.md",
        "soul",
        "soul.md",
        "style",
        "style.md",
    }
)
EXPECTED_EDITABLE_CORE_FILES: frozenset[str] = frozenset({"soul.md", "identity.md", "style.md"})

# Audited 2026-12-25 baseline of `re.compile(...)` AST calls per file in
# `consent-protocol/hushh_mcp/one_adk/*.py` (153 total across 47 files).
# Counts may decrease as host regexes are retired into ADK skills,
# but must never increase and new files must start at 0.
ONE_ADK_RE_COMPILE_BASELINE: dict[str, int] = {
    "action_card_history.py": 1,
    "action_lifecycle.py": 12,
    "action_tools.py": 1,
    "advisor_tools.py": 2,
    "agui_turn_timing.py": 6,
    "closing_line.py": 1,
    "consent_continuation.py": 4,
    "consent_redaction.py": 1,
    "consent_safe_summarizer.py": 9,
    "core_files_tools.py": 8,
    "drive_result_privacy.py": 5,
    "email_draft_choices.py": 1,
    "encrypted_session_service.py": 1,
    "feed_attention.py": 1,
    "file_offer.py": 1,
    "files_tools.py": 3,
    "finance_a2ui.py": 1,
    "finance_domain_toolset.py": 1,
    "finance_market_tools.py": 1,
    "finance_share_context.py": 1,
    "finance_ticker_resolver.py": 3,
    "follow_up_suggestions.py": 7,
    "goal_plan_proposal.py": 1,
    "history_descriptors.py": 4,
    "history_projection.py": 2,
    "inbox_receipt_result.py": 2,
    "live_portfolio_valuation.py": 7,
    "mcp_pending_call.py": 1,
    "memory_page_tools.py": 4,
    "morphy_a2ui.py": 1,
    "morphy_a2ui_toolset.py": 3,
    "multimodal_attachments.py": 2,
    "native_chat_output.py": 23,
    "owner_ai_run_errors.py": 2,
    "pending_email_draft.py": 2,
    "person_history.py": 2,
    "person_lookup.py": 8,
    "plaid_connector_tools.py": 1,
    "pod_chat_tools.py": 1,
    "queued_input.py": 1,
    "receipt_client_tools.py": 2,
    "run_errors.py": 3,
    "shared_with_me_card.py": 4,
    "statement_artifact_staging.py": 2,
    "text_attachments.py": 1,
    "wiki_recall_tools.py": 1,
    "workspace_mcp_tools.py": 2,
}


def count_re_compile_calls(source: str, filename: str = "<memory>") -> int:
    """Count AST calls to `re.compile(...)`, including aliased imports."""
    tree = ast.parse(source, filename=filename)
    re_module_aliases: set[str] = {"re"}
    re_compile_aliases: set[str] = set()

    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                if alias.name == "re":
                    re_module_aliases.add(alias.asname or "re")
        elif isinstance(node, ast.ImportFrom) and node.module == "re":
            for alias in node.names:
                if alias.name == "compile":
                    re_compile_aliases.add(alias.asname or "compile")

    count = 0
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call):
            continue
        fn = node.func
        if (
            isinstance(fn, ast.Attribute)
            and fn.attr == "compile"
            and isinstance(fn.value, ast.Name)
            and fn.value.id in re_module_aliases
        ):
            count += 1
        elif isinstance(fn, ast.Name) and fn.id in re_compile_aliases:
            count += 1
    return count


def evaluate_one_adk_regex_ratchet(
    counts_by_file: dict[str, int],
    baseline: dict[str, int],
) -> list[str]:
    """Return ratchet violation lines when any module exceeds its audited ceiling."""
    violations: list[str] = []
    for filename, count in sorted(counts_by_file.items()):
        allowed = baseline.get(filename, 0)
        if count > allowed:
            violations.append(
                f"consent-protocol/hushh_mcp/one_adk/{filename}: "
                f"found {count} re.compile call(s), baseline ceiling is {allowed} (+{count - allowed})"
            )
    return violations


def format_regex_ratchet_failure(violations: list[str]) -> str:
    joined = "\n".join(f"  - {item}" for item in violations)
    return (
        "One ADK host semantic-interceptor ratchet failed:\n"
        f"{joined}\n\n"
        f"See {SEMANTIC_BOUNDARY_DOC}: intelligence owns semantic meaning while deterministic "
        "host Python owns custody, schemas, and safety.\n"
        f"Author semantic behavior in ADK SKILL.md playbooks under {ADK_SKILLS_DIR} "
        "instead of adding new host re.compile patterns in hushh_mcp/one_adk/*.py."
    )


def extract_frontend_core_file_ids(ts_source: str) -> set[str]:
    match = re.search(
        r"export\s+const\s+CORE_AGENT_MARKDOWN_IDS\s*=\s*\[([^\]]+)\]",
        ts_source,
    )
    if not match:
        return set()
    return set(re.findall(r'["\']([^"\']+\.md)["\']', match.group(1)))


def test_ratchet_b_four_core_files_contract_parity() -> None:
    """Ratchet B: backend and frontend declare the exact 4 Core Files."""
    assert set(_CANONICAL_CORE_FILES.values()) == EXPECTED_CORE_FILES, (
        "core_files_tools._CANONICAL_CORE_FILES must map to the exact 4 Core Files: "
        f"{sorted(EXPECTED_CORE_FILES)}"
    )
    assert set(_CANONICAL_CORE_FILES.keys()) == EXPECTED_CORE_KEYS
    assert _EDITABLE_CORE_FILES == EXPECTED_EDITABLE_CORE_FILES

    frontend_core_files_ts = (
        REPO_ROOT / "hushh-webapp" / "lib" / "pkm" / "agent-core-markdown-files.ts"
    )
    if frontend_core_files_ts.is_file():
        frontend_ids = extract_frontend_core_file_ids(
            frontend_core_files_ts.read_text(encoding="utf-8")
        )
        assert frontend_ids == EXPECTED_CORE_FILES, (
            "Frontend CORE_AGENT_MARKDOWN_IDS drifted from backend _CANONICAL_CORE_FILES: "
            f"frontend={sorted(frontend_ids)} expected={sorted(EXPECTED_CORE_FILES)}"
        )


def test_ratchet_b_negative_control_rejects_three_file_regression() -> None:
    """Negative control: dropping style.md fails the 4-Core-Files parity check."""
    regressed_ts = (
        'export const CORE_AGENT_MARKDOWN_IDS = ["memory.md", "identity.md", "soul.md"] as const;'
    )
    assert extract_frontend_core_file_ids(regressed_ts) != EXPECTED_CORE_FILES


def test_ratchet_c_one_adk_host_semantic_interceptor_ratchet() -> None:
    """Ratchet C: no new re.compile calls in hushh_mcp/one_adk/*.py beyond audited baseline."""
    actual_counts: dict[str, int] = {}
    for path in sorted(ONE_ADK_DIR.glob("*.py")):
        count = count_re_compile_calls(
            path.read_text(encoding="utf-8"),
            filename=str(path),
        )
        if count > 0:
            actual_counts[path.name] = count

    violations = evaluate_one_adk_regex_ratchet(
        actual_counts,
        ONE_ADK_RE_COMPILE_BASELINE,
    )
    assert not violations, format_regex_ratchet_failure(violations)


def test_ratchet_c_negative_control_detects_new_and_aliased_re_compile() -> None:
    """Negative control: new regexes (direct or aliased) fail with semantic-boundary guidance."""
    direct_source = "import re\nPAT = re.compile(r'foo')\n"
    aliased_source = (
        "import re as rx\n"
        "from re import compile as make_pat\n"
        "A = rx.compile(r'a')\n"
        "B = make_pat(r'b')\n"
    )
    assert count_re_compile_calls(direct_source) == 1
    assert count_re_compile_calls(aliased_source) == 2

    # Case 1: Existing baseline file grows by +1.
    grown_counts = dict(ONE_ADK_RE_COMPILE_BASELINE)
    grown_counts["action_tools.py"] = ONE_ADK_RE_COMPILE_BASELINE["action_tools.py"] + 1
    grown_violations = evaluate_one_adk_regex_ratchet(
        grown_counts,
        ONE_ADK_RE_COMPILE_BASELINE,
    )
    assert len(grown_violations) == 1
    failure_text = format_regex_ratchet_failure(grown_violations)
    assert SEMANTIC_BOUNDARY_DOC in failure_text
    assert "SKILL.md" in failure_text

    # Case 2: Brand-new one_adk module introduces re.compile.
    new_module_counts = {"new_semantic_hack.py": 1}
    new_violations = evaluate_one_adk_regex_ratchet(
        new_module_counts,
        ONE_ADK_RE_COMPILE_BASELINE,
    )
    assert len(new_violations) == 1
    assert "new_semantic_hack.py" in new_violations[0]

    # Case 3: Retiring an existing regex (shrinking below baseline) passes cleanly.
    shrunk_counts = dict(ONE_ADK_RE_COMPILE_BASELINE)
    shrunk_counts["action_lifecycle.py"] = ONE_ADK_RE_COMPILE_BASELINE["action_lifecycle.py"] - 1
    assert evaluate_one_adk_regex_ratchet(shrunk_counts, ONE_ADK_RE_COMPILE_BASELINE) == []
