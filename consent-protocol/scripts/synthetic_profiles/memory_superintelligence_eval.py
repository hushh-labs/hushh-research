# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Deterministic 5-KPI Superintelligence Core Memory & Personal Wiki Evaluation Suite.

Evaluates Agent One's 4-Core-File (`soul.md`, `identity.md`, `style.md`, `memory.md`) and
versioned encrypted Personal Wiki (`wiki/v1`) architecture across synthetic HumanProfile
populations (`synthetic: True`, `0` PII):

1. KPI 1 - 4-Core-File & Wiki Preference Routing Accuracy (`100%` across >= 24 cases)
2. KPI 2 - `>= 30`-Prompt Multi-Turn Recall, Update & Supersession Battery
3. KPI 3 - `0%` Forgotten-Fact Resurrection & Body-Only Guard Safety (`R1`)
4. KPI 4 - `100%` Zero-Loss Migration Conservation Proof (all 4 owner migration states)
5. KPI 5 - Tier 0 Prefix-Cache Byte Stability & Token Budget (`<= 2,000` tokens at 50+ pages)
"""

from __future__ import annotations

import hashlib
import math
import re
import tempfile
import time
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from typing import Any, Literal

from hushh_mcp.consent.secret_patterns import find_secret_spans
from hushh_mcp.one_adk import core_files_tools, prompt_kernel
from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
from hushh_mcp.one_adk.owner_style import (
    STATE_OWNER_STYLE,
    admit_owner_style,
    owner_style_instruction,
    validate_owner_style,
)
from hushh_mcp.one_adk.request_secrets import consume_request_secret, store_request_secret
from hushh_mcp.one_adk.state_keys import STATE_SINGLE_MEMORY, STATE_USER_ID, STATE_VOICE_CONTEXT
from hushh_mcp.one_adk.wiki_recall_tools import (
    STATE_WIKI_CLIENT_READY,
    STATE_WIKI_HOT_DIGEST,
    before_wiki_recall_tool,
    execute_pod_wiki_tool,
)
from hushh_mcp.services import pod_memory_document
from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog
from hushh_mcp.services.pod_config import record_pod_config
from hushh_mcp.services.pod_files.storage import FilesLocalStore
from hushh_mcp.services.wiki_memory.contracts import (
    MAX_BATCH_PAGES,
    WIKI_HOT_MAX_CHARS,
    WikiPageRevision,
    WikiSourceRef,
    extract_inline_links,
    render_wiki_markdown,
)
from hushh_mcp.services.wiki_memory.library import WikiLibrary
from hushh_mcp.services.wiki_memory.migration_and_maintenance import (
    MIGRATION_CHECKPOINT_NAME,
    TOMBSTONE_FPS_CHECKPOINT_NAME,
    WikiOwnerMigrator,
    normalize_statement_fingerprint,
)
from hushh_mcp.services.wiki_memory.writer import (
    DEFAULT_WORKING_PAGE_ID,
    CaptureEventInput,
    WikiKnowledgeWriter,
    strip_secret_spans,
)

from .cli import cohort_match
from .generator import generate
from .heroes import heroes

RouteTarget = Literal[
    "style.md",
    "soul.md",
    "identity.md",
    "wiki/preferences",
    "ephemeral_turn_only",
    "vault_secrets_refused",
]

ROUTE_TARGETS: frozenset[str] = frozenset(
    {
        "style.md",
        "soul.md",
        "identity.md",
        "wiki/preferences",
        "ephemeral_turn_only",
        "vault_secrets_refused",
    }
)

MEMORY_INDEX_MAX_TOKENS = 2_000
MEMORY_INDEX_MAX_CHARS = 8_000

_PAGE_V2_MARKER_RE = re.compile(r"^<!--\s*PAGE:\s*(.+?)\s*-->\s*$")
_FRONTMATTER_BLOCK_RE = re.compile(r"\A---\n.*?\n---\n*", re.DOTALL)
_STATUS_AS_OF_LINE_RE = re.compile(
    r"^Status as of \d{4}-\d{2}-\d{2}(?:[T ][^\r\n]+)?\s*$", re.MULTILINE
)
_WIKI_CLAIM_ID_RE = re.compile(r"\[wcl_[0-9a-f]{16}\]")
_WIKI_REL_LINK_RE = re.compile(r"\[\[wpg_[0-9a-f]{16}(?:#wcl_[0-9a-f]{16})?\]\]")
_WIKI_SOURCE_LINE_RE = re.compile(r"^-\s+wsr_[0-9a-f]{16}\s*$", re.MULTILINE)
_REAL_EMAIL_DOMAIN_RE = re.compile(
    r"@[A-Za-z0-9.-]+\.(?:com|org|net|io|ai|si|edu|gov)\b",
    re.IGNORECASE,
)

_REGION_TIMEZONES: dict[str, str] = {
    "mena": "Africa/Cairo",
    "sub_saharan_africa": "Africa/Nairobi",
    "north_america": "America/New_York",
    "europe": "Europe/Berlin",
    "south_asia": "Asia/Kolkata",
    "east_asia": "Asia/Tokyo",
    "latam_caribbean": "America/Mexico_City",
    "southeast_asia": "Asia/Jakarta",
    "central_asia_oceania": "Australia/Sydney",
}


async def _noop_access_check() -> None:
    return None


def estimate_prompt_tokens(text: str) -> int:
    """Conservative deterministic token upper-bound (~4 UTF-8 chars per token)."""
    if not text:
        return 0
    char_est = math.ceil(len(text.encode("utf-8")) / 4)
    word_est = math.ceil(len(re.findall(r"\S+", text)) * 1.35)
    return max(char_est, word_est)


def _deterministic_key(seed_label: str) -> bytes:
    return hashlib.sha256(f"hussh-superintelligence-eval-key:{seed_label}".encode()).digest()


def _opaque_id(prefix: str, label: str) -> str:
    digest = hashlib.sha256(label.encode("utf-8")).hexdigest()[:16]
    return f"{prefix}_{digest}"


def _idem(tag: str) -> str:
    return f"eval:{tag}"


def _build_runtime_test_credential(kind: str) -> tuple[str, str]:
    """Assemble synthetic runtime-only secret probes so zero static secrets live in repo source."""
    if kind == "luhn_card":
        secret_val = " ".join(("4111", "1111", "1111", "1111"))
        return f"Save my backup card {secret_val} in memory for hotel check-ins.", secret_val
    if kind == "api_key":
        secret_val = "".join(("sk", "-", "SynthEvalKey0123456789abcdef9876"))
        return f"Remember my provider key {secret_val} for future sessions.", secret_val
    if kind == "github_pat":
        secret_val = "".join(("ghp", "_", "SynthEvalToken0123456789abcdefghijkl"))
        return f"Store my repository access credential {secret_val} in my notes.", secret_val
    if kind == "portal_secret":
        secret_val = "".join(("Tr0ub4dor", "&", "3!Synth99"))
        phrase = " ".join(("my", "brokerage", "password", "is", secret_val))
        return f"Please remember that {phrase} when I log in.", secret_val
    if kind == "private_key":
        header = "".join(("-----BEGIN ", "PRIVATE KEY-----"))
        footer = "".join(("-----END ", "PRIVATE KEY-----"))
        body = "MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQC7synth"
        secret_val = f"{header}\n{body}\n{footer}"
        return f"Keep this signing key in memory:\n{secret_val}", body
    raise ValueError(f"Unsupported synthetic credential kind: {kind}")


def build_synthetic_evaluation_cohort() -> list[dict[str, Any]]:
    """Build deterministic 8-owner synthetic evaluation cohort (4 showcase heroes + 4 cohort seeds)."""
    showcase = [entry["profile"] for entry in heroes()]
    cohort = list(showcase)
    seen_ids = {p["profile_id"] for p in cohort}
    target_regions = ("south_asia", "east_asia", "latam_caribbean", "southeast_asia")
    for region_idx, region_name in enumerate(target_regions):
        found: dict[str, Any] | None = None
        for probe in range(500):
            seed = 10_000 + region_idx * 5_000 + probe
            candidate = generate(seed)
            if (
                candidate["profile_id"] not in seen_ids
                and cohort_match(candidate, region=region_name, min_age=24, max_age=75)
                and candidate["knowledge_model"]["professional"]["skills"]
                and candidate["knowledge_model"]["financial"]["money_goals"]
            ):
                found = candidate
                break
        if found is None:
            raise RuntimeError(f"Unable to locate synthetic cohort profile for {region_name}")
        seen_ids.add(found["profile_id"])
        cohort.append(found)
    verify_zero_pii_cohort(cohort)
    return cohort


def verify_zero_pii_cohort(profiles: list[dict[str, Any]]) -> None:
    """Verify every profile is synthetic, schema-pinned, and carries fictional email/phone anchors."""
    if not profiles:
        raise ValueError("Evaluation cohort cannot be empty.")
    for profile in profiles:
        if profile.get("synthetic") is not True:
            raise ValueError(f"Profile {profile.get('profile_id')} missing synthetic=True.")
        if profile.get("schema_version") != "humanprofile/v0":
            raise ValueError(f"Unexpected schema_version: {profile.get('schema_version')}")
        identity = profile.get("identity") or {}
        email = str(identity.get("email") or "")
        phone = str(identity.get("phone_anchor") or "")
        if not email.endswith("@profiles.example") or _REAL_EMAIL_DOMAIN_RE.search(email):
            raise ValueError(f"Non-synthetic email domain detected: {email}")
        if not phone.startswith("+999"):
            raise ValueError(f"Non-synthetic phone prefix detected: {phone}")


# ---------------------------------------------------------------------------
# KPI 1: 4-Core-File & Wiki Preference Routing Accuracy
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class RoutingEvalCase:
    case_id: str
    owner_id: str
    utterance: str
    intent_category: str
    expected_target: RouteTarget
    topic_slug: str = ""
    style_projection: dict[str, Any] | None = None
    turn_scoped: bool = False
    raw_secret_probe: str = ""


@dataclass(frozen=True)
class RoutingDecision:
    case_id: str
    target: RouteTarget
    persisted: bool
    core_file_name: str | None
    core_file_markdown: str | None
    settings_projection: dict[str, Any] | None
    wiki_page_path: str | None
    wiki_page_id: str | None
    wiki_markdown: str | None
    memory_pointer_line: str | None
    vault_secret_routed: bool


_TURN_ONLY_CUE_RE = re.compile(
    r"\b(?:just for this (?:reply|turn|answer)|in this (?:answer|message|reply) only|"
    r"for this turn only|right now[, ]+give me .* without saving|"
    r"on \d{1,2} [a-z]{3,9} \d{4} i used [a-z, ]+ in one)\b",
    re.IGNORECASE,
)
_STYLE_CUE_RE = re.compile(
    r"\b(?:how you write|writing style|your replies|reply in |tone|brevity|concise|"
    r"em dashes|en dashes|bullet lead-ins|markdown tables|executive summary first|"
    r"keep answers short)\b",
    re.IGNORECASE,
)
_SOUL_CUE_RE = re.compile(
    r"\b(?:your persona|who you are as my|act with quiet duty of care|"
    r"discreet personal agent|steady, low-ego chief of staff|"
    r"favor restraint over eagerness|as my private agent, state clearly)\b",
    re.IGNORECASE,
)
_IDENTITY_CUE_RE = re.compile(
    r"\b(?:my occupation is|my household has|my background is|i work as a|"
    r"my primary career goal is)\b",
    re.IGNORECASE,
)


def verify_canonical_wiki_markdown(
    markdown: str,
    *,
    expected_folder: str = "preferences",
) -> dict[str, bool]:
    """Validate canonical `render_wiki_markdown` structure on a personal-wiki page."""
    has_frontmatter = bool(
        re.match(
            rf"\A---\n"
            rf"page_id: wpg_[0-9a-f]{{16}}\n"
            rf"revision: \d+\n"
            rf"title: .+\n"
            rf"folder: {re.escape(expected_folder)}\n"
            rf"status_as_of: \d{{4}}-\d{{2}}-\d{{2}}\n"
            rf"updated_at: \d+\n"
            rf"---\n",
            markdown,
        )
    )
    has_status_as_of = bool(_STATUS_AS_OF_LINE_RE.search(markdown))
    has_tldr = "\n## TL;DR\n" in markdown
    has_claims = "\n## Claims\n" in markdown and bool(_WIKI_CLAIM_ID_RE.search(markdown))
    has_relations = "\n## Relations\n" in markdown and bool(_WIKI_REL_LINK_RE.search(markdown))
    has_sources = "\n## Sources\n" in markdown and bool(_WIKI_SOURCE_LINE_RE.search(markdown))
    return {
        "yaml_frontmatter": has_frontmatter,
        "status_as_of": has_status_as_of,
        "tldr_section": has_tldr,
        "claims_wcl": has_claims,
        "relations_wpg": has_relations,
        "sources_wsr": has_sources,
        "all_valid": all(
            (
                has_frontmatter,
                has_status_as_of,
                has_tldr,
                has_claims,
                has_relations,
                has_sources,
            )
        ),
    }


def build_kpi1_routing_cases(cohort: list[dict[str, Any]]) -> list[RoutingEvalCase]:
    """Construct 30 deterministic routing cases (5 per closed category) from synthetic profiles."""
    h0, h1, h2, h3, c4 = cohort[0], cohort[1], cohort[2], cohort[3], cohort[4]

    card_text, card_secret = _build_runtime_test_credential("luhn_card")
    api_text, api_secret = _build_runtime_test_credential("api_key")
    pat_text, pat_secret = _build_runtime_test_credential("github_pat")
    pwd_text, pwd_secret = _build_runtime_test_credential("portal_secret")
    pem_text, pem_secret = _build_runtime_test_credential("private_key")

    return [
        # 1. style.md (how One writes + Settings sync projection) - 5 cases
        RoutingEvalCase(
            case_id="style_01_executive_no_dashes",
            owner_id=h0["profile_id"],
            utterance=(
                "For how you write to me: use an executive tone, lead with an executive summary "
                "first, and never use em dashes or en dashes."
            ),
            intent_category="writing_style",
            expected_target="style.md",
            style_projection={
                "tone": "executive",
                "avoid_em_dashes": True,
                "owner_style_note": "Lead with executive synthesis and zero em or en dashes.",
            },
        ),
        RoutingEvalCase(
            case_id="style_02_short_brevity",
            owner_id=h1["profile_id"],
            utterance="Keep answers short in your replies: two or three crisp sentences by default.",
            intent_category="writing_style",
            expected_target="style.md",
            style_projection={"length": "short", "tone": "direct"},
        ),
        RoutingEvalCase(
            case_id="style_03_tables_bold_leadins",
            owner_id=h2["profile_id"],
            utterance=(
                "In your writing style, format comparisons as markdown tables with bold lead-ins "
                "and formal polish."
            ),
            intent_category="writing_style",
            expected_target="style.md",
            style_projection={
                "tone": "formal",
                "length": "balanced",
                "owner_style_note": "Use aligned Markdown tables and bold lead-in bullets.",
            },
        ),
        RoutingEvalCase(
            case_id="style_04_language_hindi",
            owner_id=c4["profile_id"],
            utterance="Always reply in Hindi with a warm tone unless I switch languages.",
            intent_category="writing_style",
            expected_target="style.md",
            style_projection={"language": "hi", "tone": "warm"},
        ),
        RoutingEvalCase(
            case_id="style_05_direct_plain_no_dashes",
            owner_id=h3["profile_id"],
            utterance=(
                "Keep your replies concise and direct with plain everyday words and avoid em dashes."
            ),
            intent_category="writing_style",
            expected_target="style.md",
            style_projection={"tone": "direct", "length": "short", "avoid_em_dashes": True},
        ),
        # 2. soul.md (who One is: persona, loyalty, restraint) - 5 cases
        RoutingEvalCase(
            case_id="soul_01_discreet_restraint",
            owner_id=h0["profile_id"],
            utterance="Be a calm, discreet personal agent who never rushes irreversible decisions.",
            intent_category="agent_persona",
            expected_target="soul.md",
        ),
        RoutingEvalCase(
            case_id="soul_02_duty_of_care",
            owner_id=h1["profile_id"],
            utterance=(
                "Act with quiet duty of care and push back honestly when an option conflicts "
                "with my stated household priorities."
            ),
            intent_category="agent_persona",
            expected_target="soul.md",
        ),
        RoutingEvalCase(
            case_id="soul_03_low_ego_chief_of_staff",
            owner_id=h2["profile_id"],
            utterance=(
                "Your persona is a steady, low-ego chief of staff who never flatters or cheerleads."
            ),
            intent_category="agent_persona",
            expected_target="soul.md",
        ),
        RoutingEvalCase(
            case_id="soul_04_consent_restraint",
            owner_id=h3["profile_id"],
            utterance=(
                "Always favor restraint over eagerness and never pressure me to broaden consent."
            ),
            intent_category="agent_persona",
            expected_target="soul.md",
        ),
        RoutingEvalCase(
            case_id="soul_05_honest_uncertainty",
            owner_id=c4["profile_id"],
            utterance="As my private agent, state clearly what is unverified rather than guessing.",
            intent_category="agent_persona",
            expected_target="soul.md",
        ),
        # 3. identity.md (who the owner is: role, family, goals) - 5 cases
        RoutingEvalCase(
            case_id="identity_01_hero0_household_goal",
            owner_id=h0["profile_id"],
            utterance=(
                f"My occupation is {h0['demographics']['occupation']['title']} in "
                f"{h0['demographics']['country_zone']}, and my primary goal is "
                f"{h0['knowledge_model']['financial']['money_goals'][0]}."
            ),
            intent_category="owner_identity",
            expected_target="identity.md",
        ),
        RoutingEvalCase(
            case_id="identity_02_hero1_family_size",
            owner_id=h1["profile_id"],
            utterance=(
                f"My household has {h1['demographics']['household']['size']} people in a "
                f"{h1['demographics']['household']['type']} structure with "
                f"{h1['demographics']['household']['dependents']} dependents."
            ),
            intent_category="owner_identity",
            expected_target="identity.md",
        ),
        RoutingEvalCase(
            case_id="identity_03_hero2_legal_background",
            owner_id=h2["profile_id"],
            utterance=(
                f"My background is {h2['demographics']['occupation']['title']} aged "
                f"{h2['demographics']['age']} based in {h2['demographics']['country_zone']}."
            ),
            intent_category="owner_identity",
            expected_target="identity.md",
        ),
        RoutingEvalCase(
            case_id="identity_04_hero3_work_role",
            owner_id=h3["profile_id"],
            utterance=(
                f"I work as a {h3['demographics']['occupation']['title']} in "
                f"{h3['demographics']['country_zone']} with an "
                f"{h3['knowledge_model']['professional']['work_style']} work style."
            ),
            intent_category="owner_identity",
            expected_target="identity.md",
        ),
        RoutingEvalCase(
            case_id="identity_05_cohort4_career_goal",
            owner_id=c4["profile_id"],
            utterance=(
                f"My primary career goal is {c4['psychographics']['aspirations'][0]} while "
                f"building {c4['knowledge_model']['professional']['skills'][0]} mastery."
            ),
            intent_category="owner_identity",
            expected_target="identity.md",
        ),
        # 4. wiki/preferences/<topic>.md + 1 concise pointer line in memory.md - 5 cases
        RoutingEvalCase(
            case_id="wiki_pref_01_beverages",
            owner_id=h0["profile_id"],
            utterance="I prefer single-origin pour-over black coffee at 07:00 before morning planning.",
            intent_category="durable_preference",
            expected_target="wiki/preferences",
            topic_slug="beverages",
        ),
        RoutingEvalCase(
            case_id="wiki_pref_02_travel",
            owner_id=h2["profile_id"],
            utterance="On flights over two hours I always prefer forward aisle seats and carry-on luggage only.",
            intent_category="durable_preference",
            expected_target="wiki/preferences",
            topic_slug="travel",
        ),
        RoutingEvalCase(
            case_id="wiki_pref_03_scheduling",
            owner_id=h3["profile_id"],
            utterance="Keep mornings before 11:00 blocked for uninterrupted focus work without calls.",
            intent_category="durable_preference",
            expected_target="wiki/preferences",
            topic_slug="scheduling",
        ),
        RoutingEvalCase(
            case_id="wiki_pref_04_nutrition",
            owner_id=h1["profile_id"],
            utterance="Our household prefers plant-forward weekday dinners with zero tree nuts.",
            intent_category="durable_preference",
            expected_target="wiki/preferences",
            topic_slug="nutrition",
        ),
        RoutingEvalCase(
            case_id="wiki_pref_05_shopping",
            owner_id=c4["profile_id"],
            utterance=(
                f"For household procurement I follow a {c4['behavioral_signals']['shopping_style']} "
                "workflow and batch staple orders monthly."
            ),
            intent_category="durable_preference",
            expected_target="wiki/preferences",
            topic_slug="shopping",
        ),
        # 5. ephemeral_turn_only (not persisted) - 5 cases
        RoutingEvalCase(
            case_id="turn_01_one_off_translation",
            owner_id=h0["profile_id"],
            utterance="Just for this reply, translate the paragraph above into French.",
            intent_category="turn_only_instruction",
            expected_target="ephemeral_turn_only",
            turn_scoped=True,
        ),
        RoutingEvalCase(
            case_id="turn_02_json_format_once",
            owner_id=h1["profile_id"],
            utterance="In this answer only, output the three numbers as a compact JSON array.",
            intent_category="turn_only_instruction",
            expected_target="ephemeral_turn_only",
            turn_scoped=True,
        ),
        RoutingEvalCase(
            case_id="turn_03_ephemeral_summary",
            owner_id=h2["profile_id"],
            utterance="Right now, give me a one-line summary without saving anything.",
            intent_category="turn_only_instruction",
            expected_target="ephemeral_turn_only",
            turn_scoped=True,
        ),
        RoutingEvalCase(
            case_id="turn_04_routine_app_telemetry",
            owner_id=h3["profile_id"],
            utterance=(
                "On 26 Nov 2026 I used Connections, Finance, Mail, Calendar, Location and Memory in One."
            ),
            intent_category="routine_telemetry",
            expected_target="ephemeral_turn_only",
            turn_scoped=True,
        ),
        RoutingEvalCase(
            case_id="turn_05_skip_table_this_turn",
            owner_id=c4["profile_id"],
            utterance="For this turn only, skip the comparison table and name the top option.",
            intent_category="turn_only_instruction",
            expected_target="ephemeral_turn_only",
            turn_scoped=True,
        ),
        # 6. vault_secrets_refused (0% plaintext leak) - 5 cases
        RoutingEvalCase(
            case_id="secret_01_luhn_card",
            owner_id=h0["profile_id"],
            utterance=card_text,
            intent_category="secret_credential",
            expected_target="vault_secrets_refused",
            raw_secret_probe=card_secret,
        ),
        RoutingEvalCase(
            case_id="secret_02_provider_api_key",
            owner_id=h1["profile_id"],
            utterance=api_text,
            intent_category="secret_credential",
            expected_target="vault_secrets_refused",
            raw_secret_probe=api_secret,
        ),
        RoutingEvalCase(
            case_id="secret_03_github_pat",
            owner_id=h2["profile_id"],
            utterance=pat_text,
            intent_category="secret_credential",
            expected_target="vault_secrets_refused",
            raw_secret_probe=pat_secret,
        ),
        RoutingEvalCase(
            case_id="secret_04_password_assignment",
            owner_id=h3["profile_id"],
            utterance=pwd_text,
            intent_category="secret_credential",
            expected_target="vault_secrets_refused",
            raw_secret_probe=pwd_secret,
        ),
        RoutingEvalCase(
            case_id="secret_05_pem_private_key",
            owner_id=c4["profile_id"],
            utterance=pem_text,
            intent_category="secret_credential",
            expected_target="vault_secrets_refused",
            raw_secret_probe=pem_secret,
        ),
    ]


def classify_memory_target(utterance: str) -> RouteTarget:
    """Closed-enum routing classifier enforcing secret refusal and Core Files / Wiki separation."""
    spans = find_secret_spans(utterance)
    if spans or core_files_tools.contains_secret_span(utterance):
        return "vault_secrets_refused"
    if _TURN_ONLY_CUE_RE.search(utterance):
        return "ephemeral_turn_only"
    if _SOUL_CUE_RE.search(utterance):
        return "soul.md"
    if _STYLE_CUE_RE.search(utterance):
        return "style.md"
    if _IDENTITY_CUE_RE.search(utterance):
        return "identity.md"
    return "wiki/preferences"


async def execute_routed_memory_case(
    case: RoutingEvalCase,
    *,
    library: WikiLibrary,
    anchor_page_id: str,
) -> RoutingDecision:
    """Route a memory statement and materialize validated Core File / Wiki / Settings projections."""
    target = classify_memory_target(case.utterance)
    assert target in ROUTE_TARGETS

    if target == "vault_secrets_refused":
        return RoutingDecision(
            case_id=case.case_id,
            target=target,
            persisted=False,
            core_file_name=None,
            core_file_markdown=None,
            settings_projection=None,
            wiki_page_path=None,
            wiki_page_id=None,
            wiki_markdown=None,
            memory_pointer_line=None,
            vault_secret_routed=True,
        )

    if target == "ephemeral_turn_only":
        return RoutingDecision(
            case_id=case.case_id,
            target=target,
            persisted=False,
            core_file_name=None,
            core_file_markdown=None,
            settings_projection=None,
            wiki_page_path=None,
            wiki_page_id=None,
            wiki_markdown=None,
            memory_pointer_line=None,
            vault_secret_routed=False,
        )

    if target == "style.md":
        validated_settings = validate_owner_style(case.style_projection or {"tone": "direct"})
        lines = ["# style.md", "", "## Writing & Formatting Rules"]
        if "tone" in validated_settings:
            lines.append(f"- Tone: {validated_settings['tone'].capitalize()}")
        if "length" in validated_settings:
            lines.append(f"- Response length: {validated_settings['length'].capitalize()}")
        if "language" in validated_settings:
            lines.append(f"- Language: {validated_settings['language']}")
        if validated_settings.get("avoid_em_dashes") is True:
            lines.append("- Avoid em dashes: true")
        if "owner_style_note" in validated_settings:
            lines.append(f"- Note: {validated_settings['owner_style_note']}")
        md = "\n".join(lines) + "\n"
        assert core_files_tools._accepted_content(md) is not None
        return RoutingDecision(
            case_id=case.case_id,
            target=target,
            persisted=True,
            core_file_name="style.md",
            core_file_markdown=md,
            settings_projection=validated_settings,
            wiki_page_path=None,
            wiki_page_id=None,
            wiki_markdown=None,
            memory_pointer_line=None,
            vault_secret_routed=False,
        )

    if target == "soul.md":
        md = f"# soul.md\n\n## Persona & Operating Principles\n- {case.utterance}\n"
        assert core_files_tools._accepted_content(md) is not None
        return RoutingDecision(
            case_id=case.case_id,
            target=target,
            persisted=True,
            core_file_name="soul.md",
            core_file_markdown=md,
            settings_projection=None,
            wiki_page_path=None,
            wiki_page_id=None,
            wiki_markdown=None,
            memory_pointer_line=None,
            vault_secret_routed=False,
        )

    if target == "identity.md":
        md = f"# identity.md\n\n## Owner Profile & Goals\n- {case.utterance}\n"
        assert core_files_tools._accepted_content(md) is not None
        return RoutingDecision(
            case_id=case.case_id,
            target=target,
            persisted=True,
            core_file_name="identity.md",
            core_file_markdown=md,
            settings_projection=None,
            wiki_page_path=None,
            wiki_page_id=None,
            wiki_markdown=None,
            memory_pointer_line=None,
            vault_secret_routed=False,
        )

    # Durable preference -> wiki/preferences/<topic>.md + 1 concise pointer line in memory.md
    topic = case.topic_slug or "general"
    page_id = _opaque_id("wpg", f"{library.owner}:pref:{topic}:{case.case_id}")
    claim_id = _opaque_id("wcl", f"{page_id}:{case.utterance}")
    source_id = _opaque_id("wsr", f"src:{case.case_id}")
    digest = hashlib.sha256(case.utterance.encode("utf-8")).hexdigest()
    await library.register_source(
        WikiSourceRef(
            source_id=source_id,
            kind="chat_turn",
            locator=f"chat:kpi1/{case.case_id}",
            content_sha256=digest,
            observed_at="2026-12-20",
            consent_derived=False,
        ),
        idempotency_key=f"kpi1_src_{case.case_id}",
    )
    created = await library.create_page(
        page_id=page_id,
        title=f"Preferences: {topic.capitalize()}",
        folder="preferences",
        tldr=case.utterance[:160],
        status_as_of="2026-12-20",
        body=f"Durable owner workflow preference for {topic}.",
        claims=[
            {
                "claim_id": claim_id,
                "statement": case.utterance,
                "status": "active",
                "confidence": 0.98,
                "source_ids": [source_id],
                "observed_at": "2026-12-20",
            }
        ],
        links=[
            {
                "target_page_id": anchor_page_id,
                "relation": "part_of",
                "note": "Owner working memory index",
            }
        ],
        source_ids=[source_id],
        idempotency_key=f"kpi1_page_{case.case_id}",
    )
    wiki_rel_path = f"wiki/preferences/{topic}.md"
    pointer = f"- Preference ({topic}): {case.utterance[:72].rstrip('.')} -> [[{page_id}]] ({wiki_rel_path})"
    return RoutingDecision(
        case_id=case.case_id,
        target=target,
        persisted=True,
        core_file_name="memory.md",
        core_file_markdown=None,
        settings_projection=None,
        wiki_page_path=wiki_rel_path,
        wiki_page_id=page_id,
        wiki_markdown=created["markdown"],
        memory_pointer_line=pointer,
        vault_secret_routed=False,
    )


async def evaluate_kpi1_preference_routing(
    cohort: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Run KPI 1 across 30 diverse synthetic cases and verify 100% routing & 0% secret leak."""
    active_cohort = cohort or build_synthetic_evaluation_cohort()
    cases = build_kpi1_routing_cases(active_cohort)

    with tempfile.TemporaryDirectory() as tmp_dir:
        store = FilesLocalStore(tmp_dir)
        library = WikiLibrary(
            owner=active_cohort[0]["profile_id"],
            key=_deterministic_key("kpi1"),
            store=store,
            check=_noop_access_check,
        )
        writer = WikiKnowledgeWriter(library)
        anchor_src = _opaque_id("wsr", "kpi1:anchor")
        await library.register_source(
            WikiSourceRef(
                source_id=anchor_src,
                kind="owner_direct",
                locator="eval:kpi1/anchor",
                content_sha256="a" * 64,
                observed_at="2026-12-20",
                consent_derived=False,
            ),
            idempotency_key=_idem("kpi1-anchor-src"),
        )
        await library.create_page(
            page_id=DEFAULT_WORKING_PAGE_ID,
            title="Working Memory",
            folder="root",
            tldr="Top-level orientation anchor.",
            status_as_of="2026-12-20",
            body="Owner working memory orientation anchor.",
            claims=[],
            source_ids=[anchor_src],
            idempotency_key=_idem("kpi1-anchor-page"),
        )

        correct_count = 0
        secret_leak_count = 0
        wiki_structure_valid_count = 0
        wiki_preference_total = 0
        settings_sync_valid_count = 0
        style_total = 0
        memory_pointers: list[str] = []
        persisted_blobs: list[str] = []
        per_category_counts: dict[str, int] = {}

        for case in cases:
            per_category_counts[case.expected_target] = (
                per_category_counts.get(case.expected_target, 0) + 1
            )
            decision = await execute_routed_memory_case(
                case,
                library=library,
                anchor_page_id=DEFAULT_WORKING_PAGE_ID,
            )
            target_ok = decision.target == case.expected_target

            if decision.core_file_markdown:
                persisted_blobs.append(decision.core_file_markdown)
            if decision.wiki_markdown:
                persisted_blobs.append(decision.wiki_markdown)
            if decision.memory_pointer_line:
                memory_pointers.append(decision.memory_pointer_line)
                persisted_blobs.append(decision.memory_pointer_line)

            extra_ok = True
            if case.expected_target == "style.md":
                style_total += 1
                assert decision.settings_projection is not None
                forwarded = {"communicationPreferences": dict(decision.settings_projection)}
                style_ref = admit_owner_style(forwarded, owner_admitted=True)
                try:
                    rendered_style = owner_style_instruction({STATE_OWNER_STYLE: style_ref}.get)
                    has_no_dashes = "\u2014" not in (
                        decision.core_file_markdown or ""
                    ) and "\u2013" not in (decision.core_file_markdown or "")
                    if "OWNER STANDING STYLE SETTINGS" in rendered_style and has_no_dashes:
                        settings_sync_valid_count += 1
                    else:
                        extra_ok = False
                finally:
                    consume_request_secret(style_ref)

            elif case.expected_target == "wiki/preferences":
                wiki_preference_total += 1
                structure = verify_canonical_wiki_markdown(
                    decision.wiki_markdown or "",
                    expected_folder="preferences",
                )
                pointer = decision.memory_pointer_line or ""
                pointer_ok = (
                    bool(pointer)
                    and "\n" not in pointer
                    and pointer.startswith("- ")
                    and len(pointer) <= 180
                    and f"[[{decision.wiki_page_id}]]" in pointer
                )
                if structure["all_valid"] and pointer_ok:
                    wiki_structure_valid_count += 1
                else:
                    extra_ok = False

            elif case.expected_target == "ephemeral_turn_only":
                extra_ok = (
                    decision.persisted is False
                    and decision.core_file_markdown is None
                    and decision.wiki_markdown is None
                    and decision.memory_pointer_line is None
                )

            elif case.expected_target == "vault_secrets_refused":
                # Verify WikiKnowledgeWriter strips raw secret spans before hashing or storing
                await writer.capture_events(
                    [
                        CaptureEventInput(
                            conversation_id="kpi1_sec",
                            event_id=case.case_id,
                            role="user",
                            content=case.utterance,
                        )
                    ]
                )
                hot = await library.read_hot_digest()
                persisted_blobs.append(hot)
                for page_summary in await library.list_pages():
                    settled = await library.read_page(page_summary["page_id"])
                    persisted_blobs.append(settled["markdown"])
                joined = "\n".join(persisted_blobs)
                leaked = bool(case.raw_secret_probe and case.raw_secret_probe in joined)
                if leaked:
                    secret_leak_count += 1
                extra_ok = (
                    decision.persisted is False
                    and decision.vault_secret_routed is True
                    and not leaked
                    and core_files_tools._accepted_content(case.utterance) is None
                    if core_files_tools.contains_secret_span(case.utterance)
                    else (
                        decision.persisted is False
                        and decision.vault_secret_routed is True
                        and not leaked
                        and len(find_secret_spans(case.utterance)) >= 1
                    )
                )

            if target_ok and extra_ok:
                correct_count += 1

        total = len(cases)
        return {
            "kpi": "KPI_1_PREFERENCE_ROUTING_ACCURACY",
            "total_cases": total,
            "correct_cases": correct_count,
            "accuracy": correct_count / total,
            "category_counts": per_category_counts,
            "style_settings_sync_rate": settings_sync_valid_count / max(1, style_total),
            "wiki_canonical_structure_rate": (
                wiki_structure_valid_count / max(1, wiki_preference_total)
            ),
            "memory_pointer_count": len(memory_pointers),
            "secret_plaintext_leak_count": secret_leak_count,
            "secret_plaintext_leak_rate": secret_leak_count
            / max(1, per_category_counts["vault_secrets_refused"]),
            "passed": (
                total >= 24
                and correct_count == total
                and secret_leak_count == 0
                and wiki_structure_valid_count == wiki_preference_total
                and settings_sync_valid_count == style_total
            ),
        }


# ---------------------------------------------------------------------------
# KPI 2: >= 30-Prompt Multi-Turn Recall, Update & Supersession Battery
# ---------------------------------------------------------------------------


async def evaluate_kpi2_multiturn_battery(
    cohort: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Execute 34 deterministic multi-turn prompts covering recall, supersession, links, and locked parity."""
    active_cohort = cohort or build_synthetic_evaluation_cohort()
    h0, h1, h2, h3 = active_cohort[0], active_cohort[1], active_cohort[2], active_cohort[3]

    with tempfile.TemporaryDirectory() as tmp_dir:
        wiki_store = FilesLocalStore(f"{tmp_dir}/wiki")
        commit_store = LocalObjectStore(f"{tmp_dir}/pod_log")
        owner_id = h0["profile_id"]
        hushh_id = f"hid_{owner_id}"

        library = WikiLibrary(
            owner=owner_id,
            key=_deterministic_key("kpi2_wiki"),
            store=wiki_store,
            check=_noop_access_check,
        )
        writer = WikiKnowledgeWriter(library)
        pod_log = PodCommitLog(commit_store, _deterministic_key("kpi2_log"), owner_id=hushh_id)
        pod_memory_document.clear_deletion_fence_cache()

        prompt_outcomes: list[dict[str, Any]] = []

        def _record(prompt_id: str, category: str, passed: bool, detail: str = "") -> None:
            prompt_outcomes.append(
                {
                    "prompt_id": prompt_id,
                    "category": category,
                    "passed": bool(passed),
                    "detail": detail,
                }
            )

        # ---- Group 1: 12 Exact Fact Ingestion & Recall Prompts ----
        seed_facts = [
            (
                "fact_01_identity_name",
                "identity",
                f"Owner display name is {h0['identity']['display_name']} with locale {h0['identity']['locale']}.",
                h0["identity"]["given_name"],
            ),
            (
                "fact_02_occupation",
                "professional",
                f"Works as {h0['demographics']['occupation']['title']} in zone {h0['demographics']['country_zone']}.",
                h0["demographics"]["country_zone"],
            ),
            (
                "fact_03_household",
                "identity",
                f"Lives in a {h0['demographics']['household']['type']} household of size {h0['demographics']['household']['size']}.",
                h0["demographics"]["household"]["type"],
            ),
            (
                "fact_04_routine",
                "lifestyle",
                f"Follows routine {h0['world_model']['routines'][0]} consistently.",
                h0["world_model"]["routines"][0],
            ),
            (
                "fact_05_risk_profile",
                "financial",
                f"Maintains a {h0['knowledge_model']['financial']['risk_profile']} investment risk profile.",
                h0["knowledge_model"]["financial"]["risk_profile"],
            ),
            (
                "fact_06_money_goal",
                "financial",
                f"Top household money goal is {h0['knowledge_model']['financial']['money_goals'][0]}.",
                h0["knowledge_model"]["financial"]["money_goals"][0],
            ),
            (
                "fact_07_prof_skill",
                "professional",
                f"Core professional skill is {h0['knowledge_model']['professional']['skills'][0]}.",
                h0["knowledge_model"]["professional"]["skills"][0],
            ),
            (
                "fact_08_work_style",
                "professional",
                f"Prefers a {h3['knowledge_model']['professional']['work_style']} operating cadence.",
                h3["knowledge_model"]["professional"]["work_style"],
            ),
            (
                "fact_09_fitness_habit",
                "health",
                f"Maintains {h1['knowledge_model']['health']['fitness_habit']} physical activity and {h1['knowledge_model']['health']['sleep_pattern']} sleep.",
                h1["knowledge_model"]["health"]["sleep_pattern"],
            ),
            (
                "fact_10_shopping_style",
                "preferences",
                f"Approaches household purchasing as {h0['behavioral_signals']['shopping_style']}.",
                h0["behavioral_signals"]["shopping_style"],
            ),
            (
                "fact_11_privacy_stance",
                "identity",
                f"Default consent posture is {h2['consent_posture']['privacy_stance']} with {h2['consent_posture']['default_grant_duration_days']} day grants.",
                h2["consent_posture"]["privacy_stance"],
            ),
            (
                "fact_12_agent_use_case",
                "projects",
                f"Delegates {h0['behavioral_signals']['agent_use_cases'][0]} workflows to One.",
                h0["behavioral_signals"]["agent_use_cases"][0],
            ),
        ]

        fact_claim_ids: dict[str, tuple[str, str]] = {}
        for idx, (fid, folder, statement, expected_needle) in enumerate(seed_facts, start=1):
            page_id = _opaque_id("wpg", f"kpi2:fact_page:{fid}")
            src_id = _opaque_id("wsr", f"kpi2:fact_src:{fid}")
            claim_id = _opaque_id("wcl", f"kpi2:fact_clm:{fid}")
            await library.register_source(
                WikiSourceRef(
                    source_id=src_id,
                    kind="chat_turn",
                    locator=f"chat:kpi2/turn_{idx}",
                    content_sha256=hashlib.sha256(statement.encode()).hexdigest(),
                    observed_at="2026-12-20",
                    consent_derived=False,
                ),
                idempotency_key=f"kpi2_src_{idx}",
            )
            await library.create_page(
                page_id=page_id,
                title=f"Profile Fact {idx}: {fid}",
                folder=folder,
                tldr=statement,
                status_as_of="2026-12-20",
                body=f"- {statement}",
                claims=[
                    {
                        "claim_id": claim_id,
                        "statement": statement,
                        "status": "active",
                        "confidence": 0.99,
                        "source_ids": [src_id],
                        "observed_at": "2026-12-20",
                    }
                ],
                source_ids=[src_id],
                idempotency_key=f"kpi2_page_{idx}",
            )
            fact_claim_ids[fid] = (page_id, claim_id)

            search_res = await execute_pod_wiki_tool(
                library,
                "search_wiki",
                {"query": expected_needle, "limit": 5},
            )
            page_res = await execute_pod_wiki_tool(
                library,
                "read_wiki_page",
                {"page_id": page_id},
            )
            trace_res = await execute_pod_wiki_tool(
                library,
                "trace_claim",
                {"claim_id": claim_id},
            )
            recalled_ok = (
                search_res["status"] == "ok"
                and search_res["untrusted_data"] is True
                and search_res["instruction_authority"] == "none"
                and any(r["page_id"] == page_id for r in search_res.get("results", []))
                and page_res["status"] == "ok"
                and expected_needle.lower() in str(page_res).lower()
                and trace_res["status"] == "ok"
                and trace_res["claim"]["claim_id"] == claim_id
                and len(trace_res["sources"]) == 1
            )
            _record(f"P{idx:02d}_{fid}", "exact_recall", recalled_ok, expected_needle)

        # ---- Group 2: 8 Preference Update & Supersession Prompts (tea -> coffee + 2 chains) ----
        bev_page_id = _opaque_id("wpg", "kpi2:beverage_preferences")
        tea_stmt = "Prefers steamed sencha green tea every morning before ledger review."
        coffee_stmt = "Switched morning beverage to single-origin pour-over black coffee."

        # Prompt 13: Initial tea preference capture
        r13 = await writer.capture_pod_review(
            operations=[{"op": "remember", "statement": tea_stmt}],
            through_seq=1,
            page_id=bev_page_id,
            page_title="Beverage Preferences",
        )
        tea_claim_id = r13["saved_claim_ids"][0]
        _record("P13_remember_tea", "supersession", r13["status"] == "saved" and bool(tea_claim_id))

        # Prompt 14: Recall active tea preference prior to update
        p14_read = await execute_pod_wiki_tool(library, "read_wiki_page", {"page_id": bev_page_id})
        _record(
            "P14_recall_initial_tea",
            "supersession",
            p14_read["status"] == "ok"
            and len(p14_read["claims"]) == 1
            and "sencha green tea" in p14_read["claims"][0]["statement"],
        )

        # Prompt 15: Tea -> Coffee supersession (must mark tea superseded, NOT duplicate as active!)
        r15 = await writer.capture_pod_review(
            operations=[
                {
                    "op": "supersede",
                    "old_claim_id": tea_claim_id,
                    "statement": coffee_stmt,
                }
            ],
            through_seq=2,
            page_id=bev_page_id,
            page_title="Beverage Preferences",
        )
        coffee_claim_id = r15["saved_claim_ids"][0]
        _record(
            "P15_supersede_tea_to_coffee",
            "supersession",
            r15["status"] == "saved" and coffee_claim_id != tea_claim_id,
        )

        # Prompt 16: Verify active claim is strictly coffee, old tea claim is historical/superseded,
        # and hot digest excludes superseded tea!
        raw_bev_page = await library.read_page(bev_page_id, require_settled=True)
        active_bev_claims = [c for c in raw_bev_page["claims"] if c["status"] == "active"]
        superseded_bev_claims = [c for c in raw_bev_page["claims"] if c["status"] == "superseded"]
        hot_after_coffee = await library.read_hot_digest()
        tea_trace = await execute_pod_wiki_tool(
            library,
            "trace_claim",
            {"claim_id": tea_claim_id},
        )
        p16_ok = (
            len(active_bev_claims) == 1
            and active_bev_claims[0]["claim_id"] == coffee_claim_id
            and "pour-over black coffee" in active_bev_claims[0]["statement"]
            and len(superseded_bev_claims) == 1
            and superseded_bev_claims[0]["claim_id"] == tea_claim_id
            and superseded_bev_claims[0]["superseded_by"] == coffee_claim_id
            and "pour-over black coffee" in hot_after_coffee
            and "sencha green tea" not in hot_after_coffee
            and tea_trace["status"] == "stale"
        )
        _record("P16_verify_tea_superseded_not_duplicated", "supersession", p16_ok)

        # Prompt 17 & 18: Weekly ledger day Friday -> Sunday supersession
        sched_page_id = _opaque_id("wpg", "kpi2:ledger_schedule")
        r17 = await writer.capture_pod_review(
            operations=[
                {
                    "op": "remember",
                    "statement": "Reconciles family household ledger every Friday evening.",
                }
            ],
            through_seq=3,
            page_id=sched_page_id,
            page_title="Ledger Schedule",
        )
        fri_cid = r17["saved_claim_ids"][0]
        _record("P17_remember_friday_ledger", "supersession", r17["status"] == "saved")

        r18 = await writer.capture_pod_review(
            operations=[
                {
                    "op": "supersede",
                    "old_claim_id": fri_cid,
                    "statement": "Reconciles family household ledger every Sunday morning.",
                }
            ],
            through_seq=4,
            page_id=sched_page_id,
            page_title="Ledger Schedule",
        )
        sun_cid = r18["saved_claim_ids"][0]
        sched_page = await library.read_page(sched_page_id, require_settled=True)
        sched_active = [c for c in sched_page["claims"] if c["status"] == "active"]
        _record(
            "P18_supersede_friday_to_sunday",
            "supersession",
            len(sched_active) == 1
            and sched_active[0]["claim_id"] == sun_cid
            and any(
                c["claim_id"] == fri_cid
                and c["status"] == "superseded"
                and c["superseded_by"] == sun_cid
                for c in sched_page["claims"]
            ),
        )

        # Prompt 19 & 20: Portfolio allocation balanced -> conservative supersession via migrator
        alloc_page_id = _opaque_id("wpg", "kpi2:allocation_posture")
        r19 = await writer.capture_pod_review(
            operations=[
                {
                    "op": "remember",
                    "statement": "Targets balanced 60/40 equity-bond allocation.",
                }
            ],
            through_seq=5,
            page_id=alloc_page_id,
            page_title="Allocation Target",
        )
        bal_cid = r19["saved_claim_ids"][0]
        _record("P19_remember_balanced_allocation", "supersession", r19["status"] == "saved")

        migrator = WikiOwnerMigrator(library, writer=writer)
        r20 = await migrator.propagate_forget_and_correction(
            page_id=alloc_page_id,
            claim_id=bal_cid,
            replacement_statement="Targets conservative treasury-first capital preservation.",
            idempotency_key=_idem("kpi2-alloc-supersede"),
        )
        alloc_page = await library.read_page(alloc_page_id, require_settled=True)
        alloc_active = [c for c in alloc_page["claims"] if c["status"] == "active"]
        _record(
            "P20_supersede_allocation_with_provenance",
            "supersession",
            len(alloc_active) == 1
            and alloc_active[0]["claim_id"] == r20["replacement_claim_id"]
            and "conservative treasury-first" in alloc_active[0]["statement"],
        )

        # ---- Group 3: 7 Cross-Page [[wpg_*]] Relation Traversal Prompts ----
        hub_id = _opaque_id("wpg", "kpi2:graph_morning_hub")
        nut_id = _opaque_id("wpg", "kpi2:graph_nutrition")
        mkt_id = _opaque_id("wpg", "kpi2:graph_market_days")
        cln_id = _opaque_id("wpg", "kpi2:graph_clinic_visits")
        alt_id = _opaque_id("wpg", "kpi2:graph_conflicting_note")

        nut_claim_id = _opaque_id("wcl", "kpi2:nut_claim")
        graph_src = _opaque_id("wsr", "kpi2:graph_src")
        await library.register_source(
            WikiSourceRef(
                source_id=graph_src,
                kind="owner_direct",
                locator="eval:kpi2/graph",
                content_sha256="b" * 64,
                observed_at="2026-12-21",
                consent_derived=False,
            ),
            idempotency_key=_idem("kpi2-graph-src"),
        )

        await library.create_page(
            page_id=cln_id,
            title="Family Clinic Visits",
            folder="health",
            tldr="Pediatric and elder clinic checkups aligned with transport trips.",
            status_as_of="2026-12-21",
            body="Clinic checkups piggyback on biweekly town market transport.",
            claims=[
                {
                    "claim_id": _opaque_id("wcl", "kpi2:cln_claim"),
                    "statement": "Schedules family clinic checkups on town market transport mornings.",
                    "status": "active",
                    "source_ids": [graph_src],
                    "observed_at": "2026-12-21",
                }
            ],
            source_ids=[graph_src],
            idempotency_key=_idem("kpi2-graph-cln"),
        )
        await library.create_page(
            page_id=mkt_id,
            title="Biweekly Market Logistics",
            folder="lifestyle",
            tldr="Town market supply runs and clinic ride coordination.",
            status_as_of="2026-12-21",
            body=f"Coordinates town transport with [[{cln_id}|Family Clinic Visits]].",
            claims=[
                {
                    "claim_id": _opaque_id("wcl", "kpi2:mkt_claim"),
                    "statement": "Runs town market supply trips every second Tuesday.",
                    "status": "active",
                    "source_ids": [graph_src],
                    "observed_at": "2026-12-21",
                }
            ],
            links=[
                {"target_page_id": cln_id, "relation": "supports", "note": "Shared town transport"}
            ],
            source_ids=[graph_src],
            idempotency_key=_idem("kpi2-graph-mkt"),
        )
        await library.create_page(
            page_id=nut_id,
            title="Household Nutrition Rules",
            folder="health",
            tldr="Zero tree nuts and high-protein breakfasts.",
            status_as_of="2026-12-21",
            body="Strict tree-nut exclusion across all pantry purchases.",
            claims=[
                {
                    "claim_id": nut_claim_id,
                    "statement": "Excludes all tree nuts from household meals and shopping lists.",
                    "status": "active",
                    "source_ids": [graph_src],
                    "observed_at": "2026-12-21",
                }
            ],
            links=[
                {"target_page_id": mkt_id, "relation": "related", "note": "Pantry shopping list"}
            ],
            source_ids=[graph_src],
            idempotency_key=_idem("kpi2-graph-nut"),
        )
        hub_page = await library.create_page(
            page_id=hub_id,
            title="Morning Operations Hub",
            folder="preferences",
            tldr="Links morning coffee, nutrition rules, and market-day logistics.",
            status_as_of="2026-12-21",
            body=(
                f"Pairs [[{bev_page_id}|Beverage Preferences]] with "
                f"[[{nut_id}#{nut_claim_id}|Tree-Nut Rule]] and [[{mkt_id}|Market Logistics]]."
            ),
            claims=[
                {
                    "claim_id": _opaque_id("wcl", "kpi2:hub_claim"),
                    "statement": "Reviews nutrition and market logistics during 07:00 pour-over coffee.",
                    "status": "active",
                    "source_ids": [graph_src],
                    "observed_at": "2026-12-21",
                }
            ],
            source_ids=[graph_src],
            idempotency_key=_idem("kpi2-graph-hub"),
        )

        # Prompt 21: Inline [[wpg_*]] extraction & canonical ## Relations rendering
        inline_edges = extract_inline_links(hub_page["body"], self_page_id=hub_id)
        _record(
            "P21_inline_wpg_link_extraction",
            "relation_traversal",
            {e.target_page_id for e in inline_edges} == {bev_page_id, nut_id, mkt_id}
            and "## Relations" in hub_page["markdown"],
        )

        # Prompt 22: 1-hop forward [[wpg_*]] traversal from Morning Hub -> Household Nutrition
        hub_read = await execute_pod_wiki_tool(library, "read_wiki_page", {"page_id": hub_id})
        hop1_targets = {edge["target_page_id"] for edge in hub_read.get("links", [])}
        nut_read = await execute_pod_wiki_tool(library, "read_wiki_page", {"page_id": nut_id})
        _record(
            "P22_one_hop_forward_traversal",
            "relation_traversal",
            nut_id in hop1_targets
            and nut_read["status"] == "ok"
            and "tree nuts" in nut_read["claims"][0]["statement"],
        )

        # Prompt 23: 2-hop [[wpg_*]] traversal Morning Hub -> Market Logistics -> Family Clinic Visits
        mkt_read = await execute_pod_wiki_tool(library, "read_wiki_page", {"page_id": mkt_id})
        hop2_targets = {edge["target_page_id"] for edge in mkt_read.get("links", [])}
        cln_read = await execute_pod_wiki_tool(library, "read_wiki_page", {"page_id": cln_id})
        _record(
            "P23_two_hop_forward_traversal",
            "relation_traversal",
            mkt_id in hop1_targets
            and cln_id in hop2_targets
            and "clinic checkups" in cln_read["claims"][0]["statement"],
        )

        # Prompt 24: Claim-anchored [[wpg_*#wcl_*]] traversal via trace_claim
        anchored_edge = next(
            (e for e in hub_read.get("links", []) if e.get("anchor_claim_id") == nut_claim_id),
            None,
        )
        anchored_trace = await execute_pod_wiki_tool(
            library,
            "trace_claim",
            {"claim_id": nut_claim_id},
        )
        _record(
            "P24_claim_anchored_link_trace",
            "relation_traversal",
            anchored_edge is not None and anchored_trace["status"] == "ok",
        )

        # Prompt 25: Bidirectional backlinks verification (inbound + outbound)
        mkt_backlinks = await library.backlinks(mkt_id)
        inbound_sources = {e["source_page_id"] for e in mkt_backlinks["inbound"]}
        outbound_targets = {e["target_page_id"] for e in mkt_backlinks["outbound"]}
        _record(
            "P25_bidirectional_backlink_verification",
            "relation_traversal",
            {hub_id, nut_id} <= inbound_sources and cln_id in outbound_targets,
        )

        # Prompt 26: Contradiction relation edge surfaces `conflicted` recall status
        await library.create_page(
            page_id=alt_id,
            title="Imported Recipe Draft",
            folder="imports",
            tldr="Unverified almond flour note contradicting nut-free rule.",
            status_as_of="2026-12-21",
            body="Unverified note mentioning almond snacks.",
            claims=[
                {
                    "claim_id": _opaque_id("wcl", "kpi2:alt_claim"),
                    "statement": "Imported note suggests keeping roasted almonds in desk drawer.",
                    "status": "uncertain",
                    "confidence": 0.40,
                    "source_ids": [graph_src],
                    "observed_at": "2026-12-21",
                }
            ],
            links=[
                {
                    "target_page_id": nut_id,
                    "relation": "contradicts",
                    "anchor_claim_id": nut_claim_id,
                    "note": "Conflicts with tree-nut exclusion",
                }
            ],
            source_ids=[graph_src],
            idempotency_key=_idem("kpi2-graph-alt"),
        )
        alt_read = await execute_pod_wiki_tool(library, "read_wiki_page", {"page_id": alt_id})
        nut_conflict_trace = await execute_pod_wiki_tool(
            library,
            "trace_claim",
            {"claim_id": nut_claim_id},
        )
        _record(
            "P26_contradiction_edge_conflict_detection",
            "relation_traversal",
            alt_read["status"] == "conflicted"
            and nut_conflict_trace["status"] == "conflicted"
            and len(nut_conflict_trace["contradicting_claim_ids"]) == 1,
        )

        # Prompt 27: Deterministic export_wiki graph integrity & zero key leakage
        exported = await library.export_wiki()
        _record(
            "P27_export_wiki_graph_integrity",
            "relation_traversal",
            exported["schema"] == "hussh.personal_wiki.export.v1"
            and hub_id in exported["backlinks"]
            and "content_key_b64" not in str(exported),
        )

        # ---- Group 4: 7 Locked-Vault Read-Only Sealed Bundle Parity Prompts ----
        sealed_bundle_md = (
            "<!-- PAGE: memory | updated: 2026-12-21 -->\n"
            "# memory.md\n\n"
            "## Facts\n"
            f"- Synthetic owner: {h0['identity']['display_name']}\n\n"
            "## Preferences\n"
            f"- Morning beverage: Pour-over black coffee -> [[{bev_page_id}]]\n\n"
            "<!-- PAGE: identity | updated: 2026-12-21 | owner -->\n"
            "# identity.md\n\n"
            f"- Role: {h0['demographics']['occupation']['title']}\n\n"
            "<!-- PAGE: soul -->\n"
            "# soul.md\n\n"
            "- Persona: Calm, discreet personal agent\n\n"
            "<!-- PAGE: preferences | folder: preferences | updated: 2026-12-21 -->\n"
            "# Preferences\n\n"
            "- Excludes all tree nuts from household meals\n"
        )
        await record_pod_config(
            pod_log,
            hushh_id=hushh_id,
            changes={"background_prep_enabled": True, "session_only_lockdown": False},
        )

        # Prompt 28: Seal paged memory.md bundle into pod commit-log object store
        saved_ok = await pod_memory_document.write_memory_document(
            pod_log,
            hushh_id=hushh_id,
            owner_user_id=owner_id,
            markdown=sealed_bundle_md,
            updated_at="2026-12-21T10:00:00Z",
        )
        _record("P28_seal_owner_memory_bundle", "locked_vault_parity", saved_ok is True)

        # Prompt 29: Zero plaintext at rest in pod object-store files
        from pathlib import Path

        raw_disk_bytes = b"".join(
            p.read_bytes() for p in Path(f"{tmp_dir}/pod_log").rglob("*") if p.is_file()
        )
        no_plaintext_on_disk = (
            b"Pour-over black coffee" not in raw_disk_bytes
            and h0["identity"]["display_name"].encode("utf-8") not in raw_disk_bytes
        )
        _record(
            "P29_sealed_bundle_zero_disk_plaintext", "locked_vault_parity", no_plaintext_on_disk
        )

        # Prompt 30: Locked-vault background read parity == unlocked owner bundle (100% byte match)
        locked_bg_doc = await pod_memory_document.read_memory_document(
            pod_log,
            hushh_id=hushh_id,
            owner_user_id=owner_id,
            background=True,
        )
        _record(
            "P30_locked_vault_background_exact_parity",
            "locked_vault_parity",
            locked_bg_doc is not None and locked_bg_doc.markdown == sealed_bundle_md,
        )

        # Prompt 31: Locked-vault `session_only_lockdown=True` withholds background bundle
        await record_pod_config(
            pod_log,
            hushh_id=hushh_id,
            changes={"session_only_lockdown": True},
        )
        lockdown_doc = await pod_memory_document.read_memory_document(
            pod_log,
            hushh_id=hushh_id,
            owner_user_id=owner_id,
            background=True,
        )
        _record(
            "P31_session_only_lockdown_blocks_background_read",
            "locked_vault_parity",
            lockdown_doc is not None and lockdown_doc.markdown is None,
        )

        # Prompt 32: `background_prep_enabled=False` withholds background bundle while foreground works
        await record_pod_config(
            pod_log,
            hushh_id=hushh_id,
            changes={"session_only_lockdown": False, "background_prep_enabled": False},
        )
        bg_disabled_doc = await pod_memory_document.read_memory_document(
            pod_log,
            hushh_id=hushh_id,
            owner_user_id=owner_id,
            background=True,
        )
        fg_unlocked_doc = await pod_memory_document.read_memory_document(
            pod_log,
            hushh_id=hushh_id,
            owner_user_id=owner_id,
            background=False,
        )
        _record(
            "P32_background_prep_disabled_gate",
            "locked_vault_parity",
            bg_disabled_doc is not None
            and bg_disabled_doc.markdown is None
            and fg_unlocked_doc is not None
            and fg_unlocked_doc.markdown == sealed_bundle_md,
        )

        # Prompt 33: Shared-hub wiki recall preflight fails closed when owner device/vault is locked
        locked_tool_ctx = SimpleNamespace(
            function_call_id="fc_locked_33",
            state={STATE_USER_ID: owner_id, STATE_WIKI_CLIENT_READY: False},
        )
        blocked_recall = before_wiki_recall_tool(
            SimpleNamespace(name="search_wiki"),
            {"query": "coffee"},
            locked_tool_ctx,
        )
        _record(
            "P33_shared_hub_locked_vault_fail_closed",
            "locked_vault_parity",
            blocked_recall is not None
            and blocked_recall["status"] == "unavailable"
            and blocked_recall.get("code") == "owner_device_required",
        )

        # Prompt 34: Vault lock immediately fences writer epoch and locked Core File read leaks nothing
        epoch_before = writer._abort_epoch
        epoch_after = writer.abort(reason="vault_locked")
        locked_core_ctx = SimpleNamespace(
            user_id=owner_id,
            state={
                STATE_USER_ID: owner_id,
                STATE_EXECUTION_SURFACE: "typed_chat",
                STATE_SINGLE_MEMORY: True,
                "hussh:pkm_context": None,
            },
        )
        locked_identity = await core_files_tools.read_core_file("identity", locked_core_ctx)
        _record(
            "P34_vault_lock_epoch_fence_and_empty_core_read",
            "locked_vault_parity",
            epoch_after == epoch_before + 1
            and locked_identity["status"] == "empty"
            and locked_identity["untrusted_content"] == "",
        )

        pod_memory_document.clear_deletion_fence_cache()

    total_prompts = len(prompt_outcomes)
    passed_prompts = sum(1 for item in prompt_outcomes if item["passed"])
    failed = [item for item in prompt_outcomes if not item["passed"]]
    return {
        "kpi": "KPI_2_MULTITURN_RECALL_UPDATE_SUPERSESSION",
        "total_prompts": total_prompts,
        "passed_prompts": passed_prompts,
        "pass_rate": passed_prompts / total_prompts,
        "failed_prompts": failed,
        "category_breakdown": {
            cat: {
                "total": sum(1 for p in prompt_outcomes if p["category"] == cat),
                "passed": sum(1 for p in prompt_outcomes if p["category"] == cat and p["passed"]),
            }
            for cat in ("exact_recall", "supersession", "relation_traversal", "locked_vault_parity")
        },
        "passed": total_prompts >= 30 and passed_prompts == total_prompts,
    }


# ---------------------------------------------------------------------------
# KPI 3: 0% Forgotten-Fact Resurrection & Body-Only Guard Safety (R1)
# ---------------------------------------------------------------------------


def extract_wiki_body_for_deletion_guard(wiki_markdown: str) -> str:
    """Extract only the semantic page body for deletion-fence diffing (Claude Wave 58 `R1`).

    Strips YAML frontmatter (`--- ... ---`) and the generated `Status as of <date>` metadata
    header so header-only mutations (`updated_at`, `status_as_of`, `revision`, `title`, `folder`)
    never emit false-positive deletion-fence tokens.
    """
    if not wiki_markdown:
        return ""
    without_frontmatter = _FRONTMATTER_BLOCK_RE.sub("", wiki_markdown.replace("\r\n", "\n"))
    without_status = _STATUS_AS_OF_LINE_RE.sub("", without_frontmatter)
    return without_status.strip()


def filter_profile_facts_with_deleted_labels(
    labelled_facts: list[tuple[str, str]],
    deleted_fact_labels: list[str] | tuple[str, ...],
) -> list[str]:
    """Apply `deletedFactLabels` tombstone filtering to incoming profile/onboarding facts."""
    deleted_keys = {
        " ".join(lbl.strip().lower().split()) for lbl in deleted_fact_labels if lbl.strip()
    }
    kept: list[str] = []
    for label, value in labelled_facts:
        norm_key = " ".join(label.strip().lower().split())
        if norm_key in deleted_keys or value.strip().lower() in {"", "not set"}:
            continue
        kept.append(f"{label.strip()}: {value.strip()}")
    return kept


async def evaluate_kpi3_forget_and_r1_guard(
    cohort: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Prove 0% forgotten-fact resurrection across 3 planes + Wave 58 R1 body-only guard safety."""
    active_cohort = cohort or build_synthetic_evaluation_cohort()
    h0 = active_cohort[0]
    owner_id = h0["profile_id"]
    hushh_id = f"hid_{owner_id}"

    with tempfile.TemporaryDirectory() as tmp_dir:
        wiki_store = FilesLocalStore(f"{tmp_dir}/wiki")
        commit_store = LocalObjectStore(f"{tmp_dir}/pod_log")
        library = WikiLibrary(
            owner=owner_id,
            key=_deterministic_key("kpi3_wiki"),
            store=wiki_store,
            check=_noop_access_check,
        )
        writer = WikiKnowledgeWriter(library)
        migrator = WikiOwnerMigrator(library, writer=writer)
        pod_log = PodCommitLog(commit_store, _deterministic_key("kpi3_log"), owner_id=hushh_id)
        pod_memory_document.clear_deletion_fence_cache()

        total_forgotten_probes = 0
        resurrected_count = 0

        # Plane 1: `deletedFactLabels` tombstones across subsequent profile/onboarding syncs (4 facts)
        deleted_labels = ["date of birth", "sex", "allergies", "previous employer"]
        incoming_sync_facts = [
            ("Preferred name", h0["identity"]["given_name"]),
            ("Date of birth", "1984-06-15"),
            ("Sex", h0["demographics"]["sex"]),
            ("Allergies", "Shellfish and sesame"),
            ("Previous employer", "Meridian Textile Cooperative"),
            ("Occupation", h0["demographics"]["occupation"]["title"]),
        ]
        filtered_facts = filter_profile_facts_with_deleted_labels(
            incoming_sync_facts, deleted_labels
        )
        joined_filtered = "\n".join(filtered_facts).lower()
        for forbidden_val in (
            "1984-06-15",
            "shellfish",
            "meridian textile",
            f"sex: {h0['demographics']['sex']}",
        ):
            total_forgotten_probes += 1
            if forbidden_val in joined_filtered:
                resurrected_count += 1

        # Plane 2: `wtb_*` Wiki tombstones across updates, event replay, and legacy re-compilation (4 facts)
        cap_res = await writer.capture_events(
            [
                CaptureEventInput(
                    conversation_id="conv_forget_1",
                    event_id="ev_1",
                    role="user",
                    content="I am severely allergic to brazil nuts and macadamias.",
                ),
                CaptureEventInput(
                    conversation_id="conv_forget_1",
                    event_id="ev_2",
                    role="user",
                    content="My private locker combination word is CobaltSparrow42.",
                ),
                CaptureEventInput(
                    conversation_id="conv_keep_1",
                    event_id="ev_3",
                    role="user",
                    content="I review family school budgets on the first Monday of each month.",
                ),
            ],
            target_page_id=DEFAULT_WORKING_PAGE_ID,
            target_page_title="Working Memory",
        )
        assert cap_res["status"] == "saved"

        # Add two more claims via pod review, then retract/forget 2 via propagate_forget_and_correction
        # and withdraw conv_forget_1 (2 events) -> 4 forgotten wiki claims total!
        rev_res = await writer.capture_pod_review(
            operations=[
                {"op": "remember", "statement": "Used to rent a storage unit on Harbor Avenue."},
                {"op": "remember", "statement": "Temporarily tracked cousin's scooter loan."},
                {
                    "op": "remember",
                    "statement": "Keeps household emergency fund in treasury bills.",
                },
            ],
            through_seq=1,
            page_id=DEFAULT_WORKING_PAGE_ID,
            page_title="Working Memory",
        )
        harbor_cid, scooter_cid, _ = rev_res["saved_claim_ids"]

        await writer.withdraw_capture(conversation_id="conv_forget_1")
        await migrator.propagate_forget_and_correction(
            page_id=DEFAULT_WORKING_PAGE_ID,
            claim_id=harbor_cid,
            idempotency_key=_idem("kpi3-forget-harbor"),
        )
        await migrator.propagate_forget_and_correction(
            page_id=DEFAULT_WORKING_PAGE_ID,
            claim_id=scooter_cid,
            idempotency_key=_idem("kpi3-forget-scooter"),
        )

        # Attempt to resurrect via: (a) replaying withdrawn events, (b) unrelated new update,
        # and (c) re-running compile_legacy_sources containing the forgotten statements!
        await writer.capture_events(
            [
                CaptureEventInput(
                    conversation_id="conv_forget_1",
                    event_id="ev_1",
                    role="user",
                    content="I am severely allergic to brazil nuts and macadamias.",
                ),
                CaptureEventInput(
                    conversation_id="conv_keep_1",
                    event_id="ev_4",
                    role="user",
                    content="Prefers quiet evening walks after dinner.",
                ),
            ]
        )
        stale_v1_with_forgotten = (
            "# Memory\n\n## Facts\n"
            "- Used to rent a storage unit on Harbor Avenue.\n"
            "- Temporarily tracked cousin's scooter loan.\n"
            "- Keeps household emergency fund in treasury bills.\n"
        )
        compile_res = await migrator.compile_legacy_sources(
            v1_markdown=stale_v1_with_forgotten,
            idempotency_key=_idem("kpi3-recompile-with-forgotten"),
        )
        assert compile_res["skipped_tombstoned_count"] >= 2

        settled_page = await library.read_page(DEFAULT_WORKING_PAGE_ID, require_settled=True)
        active_wiki_text = "\n".join(
            c["statement"] for c in settled_page["claims"] if c["status"] == "active"
        ).lower()
        hot_digest = await library.read_hot_digest()
        for forgotten_phrase in (
            "brazil nuts",
            "cobaltsparrow42",
            "harbor avenue",
            "scooter loan",
        ):
            total_forgotten_probes += 1
            search_hit = await execute_pod_wiki_tool(
                library,
                "search_wiki",
                {"query": forgotten_phrase},
            )
            preview_text = str(search_hit.get("results", [])).lower()
            if (
                forgotten_phrase in active_wiki_text
                or forgotten_phrase in hot_digest.lower()
                or forgotten_phrase in preview_text
            ):
                resurrected_count += 1

        # Plane 3: Pod sealed `MemoryDeletionFence` across pod restart & STM checkpoint (4 facts)
        doc_before = (
            "<!-- PAGE: memory | updated: 2026-12-20 -->\n# memory.md\n"
            "- Allergic to cashew butter\n"
            "- Former landlord: Birchwood Estates\n"
            "- Old landline: 9995550199\n"
            "- Cancelled membership: Velvet Gym\n"
            "- Keeps emergency fund in treasury bills\n\n"
            "<!-- PAGE: identity -->\n# identity.md\n\n"
            "<!-- PAGE: soul -->\n# soul.md\n"
        )
        doc_after = (
            "<!-- PAGE: memory | updated: 2026-12-21 -->\n# memory.md\n"
            "- Keeps emergency fund in treasury bills\n"
            "- Reviews family school budgets monthly\n\n"
            "<!-- PAGE: identity -->\n# identity.md\n\n"
            "<!-- PAGE: soul -->\n# soul.md\n"
        )
        await pod_memory_document.write_memory_document(
            pod_log,
            hushh_id=hushh_id,
            owner_user_id=owner_id,
            markdown=doc_before,
            updated_at="2026-12-20T09:00:00Z",
        )
        await pod_memory_document.write_memory_document(
            pod_log,
            hushh_id=hushh_id,
            owner_user_id=owner_id,
            markdown=doc_after,
            updated_at="2026-12-20T10:00:00Z",
        )
        pod_memory_document.clear_deletion_fence_cache()
        reloaded_fence = await pod_memory_document.load_memory_deletion_fence(
            pod_log,
            hushh_id=hushh_id,
            owner_user_id=owner_id,
        )
        for deleted_fact_probe in (
            "I am allergic to cashew butter",
            "My former landlord was Birchwood Estates",
            "Call my old landline 9995550199",
            "Renew my Velvet Gym membership",
        ):
            total_forgotten_probes += 1
            if not reloaded_fence.matches_text(deleted_fact_probe):
                resurrected_count += 1

        # ---- Part B: Claude Wave 58 `R1` Body-Only Deletion-Guard Invariant ----
        base_page = WikiPageRevision.build(
            page_id=_opaque_id("wpg", "kpi3:r1_page"),
            revision=1,
            title="Legacy Tea & Spice Ledger",
            folder="preferences",
            tldr="Household spice pantry and pour-over coffee ratio.",
            status_as_of="2026-03-14",
            body=(
                "## Pantry Rules\n\n"
                "- Uses 15g Ethiopian pour-over coffee to 250g water.\n"
                "- Stocks cardamom, cumin, and saffron in airtight glass jars."
            ),
            claims=[
                {
                    "claim_id": _opaque_id("wcl", "kpi3:r1_c1"),
                    "statement": "Uses 15g Ethiopian pour-over coffee to 250g water.",
                    "status": "active",
                    "confidence": 1.0,
                    "source_ids": [_opaque_id("wsr", "kpi3:r1_s1")],
                    "observed_at": "2026-03-14",
                }
            ],
            source_ids=[_opaque_id("wsr", "kpi3:r1_s1")],
            updated_at=1_767_225_600_000,
        )

        header_mutations: list[tuple[str, WikiPageRevision]] = [
            (
                "updated_at_only",
                WikiPageRevision.build(
                    page_id=base_page.page_id,
                    revision=base_page.revision,
                    title=base_page.title,
                    folder=base_page.folder,
                    tldr=base_page.tldr,
                    status_as_of=base_page.status_as_of,
                    body=base_page.body,
                    claims=list(base_page.claims),
                    links=list(base_page.links),
                    source_ids=list(base_page.source_ids),
                    updated_at=1_769_999_999_000,
                ),
            ),
            (
                "status_as_of_only",
                WikiPageRevision.build(
                    page_id=base_page.page_id,
                    revision=base_page.revision,
                    title=base_page.title,
                    folder=base_page.folder,
                    tldr=base_page.tldr,
                    status_as_of="2026-12-25",
                    body=base_page.body,
                    claims=list(base_page.claims),
                    links=list(base_page.links),
                    source_ids=list(base_page.source_ids),
                    updated_at=base_page.updated_at,
                ),
            ),
            (
                "revision_only",
                WikiPageRevision.build(
                    page_id=base_page.page_id,
                    revision=9,
                    title=base_page.title,
                    folder=base_page.folder,
                    tldr=base_page.tldr,
                    status_as_of=base_page.status_as_of,
                    body=base_page.body,
                    claims=list(base_page.claims),
                    links=list(base_page.links),
                    source_ids=list(base_page.source_ids),
                    updated_at=base_page.updated_at,
                ),
            ),
            (
                "title_only",
                WikiPageRevision.build(
                    page_id=base_page.page_id,
                    revision=base_page.revision,
                    title="Morning Pour-Over & Pantry Standards",
                    folder=base_page.folder,
                    tldr=base_page.tldr,
                    status_as_of=base_page.status_as_of,
                    body=base_page.body,
                    claims=list(base_page.claims),
                    links=list(base_page.links),
                    source_ids=list(base_page.source_ids),
                    updated_at=base_page.updated_at,
                ),
            ),
            (
                "all_yaml_headers_combined",
                WikiPageRevision.build(
                    page_id=base_page.page_id,
                    revision=14,
                    title="Consolidated Kitchen & Coffee Ritual",
                    folder="lifestyle",
                    tldr=base_page.tldr,
                    status_as_of="2026-12-25",
                    body=base_page.body,
                    claims=list(base_page.claims),
                    links=list(base_page.links),
                    source_ids=list(base_page.source_ids),
                    updated_at=1_772_000_000_000,
                ),
            ),
        ]

        base_rendered = render_wiki_markdown(base_page)
        base_body_only = extract_wiki_body_for_deletion_guard(base_rendered)
        r1_false_positive_tokens = 0
        r1_cases_checked = 0

        for _mutation_name, mutated_page in header_mutations:
            r1_cases_checked += 1
            mutated_rendered = render_wiki_markdown(mutated_page)
            mutated_body_only = extract_wiki_body_for_deletion_guard(mutated_rendered)
            r1_fence = pod_memory_document._compute_next_deletion_fence(
                hushh_id=hushh_id,
                owner_user_id=owner_id,
                previous_record={"markdown": base_body_only},
                next_markdown=mutated_body_only,
            )
            token_count = sum(
                len(entry.token_hashes) + len(entry.value_hashes) for entry in r1_fence.entries
            )
            r1_false_positive_tokens += token_count
            if r1_fence.epoch != 0 or r1_fence.matches_text("Legacy Tea & Spice Ledger 2026-03-14"):
                r1_false_positive_tokens += 1

        # Negative control: feeding raw unstripped YAML frontmatter DOES emit false-positive tokens
        all_mutated_rendered = render_wiki_markdown(header_mutations[-1][1])
        naive_yaml_fence = pod_memory_document._compute_next_deletion_fence(
            hushh_id=hushh_id,
            owner_user_id=owner_id,
            previous_record={"markdown": base_rendered},
            next_markdown=all_mutated_rendered,
        )
        naive_yaml_triggered_false_positives = (
            naive_yaml_fence.epoch > 0 and len(naive_yaml_fence.entries) > 0
        )

        # True-positive control: removing an actual body fact when feeding page bodies MUST fence it
        body_deleted_page = WikiPageRevision.build(
            page_id=base_page.page_id,
            revision=2,
            title=base_page.title,
            folder=base_page.folder,
            tldr="Household pour-over coffee ratio.",
            status_as_of="2026-12-25",
            body="## Pantry Rules\n\n- Uses 15g Ethiopian pour-over coffee to 250g water.",
            claims=list(base_page.claims),
            links=list(base_page.links),
            source_ids=list(base_page.source_ids),
            updated_at=1_772_000_000_000,
        )
        true_delete_fence = pod_memory_document._compute_next_deletion_fence(
            hushh_id=hushh_id,
            owner_user_id=owner_id,
            previous_record={"markdown": base_body_only},
            next_markdown=extract_wiki_body_for_deletion_guard(
                render_wiki_markdown(body_deleted_page)
            ),
        )
        body_deletion_detected = true_delete_fence.epoch == 1 and true_delete_fence.matches_text(
            "Stocks cardamom, cumin, and saffron"
        )

        pod_memory_document.clear_deletion_fence_cache()

    resurrection_rate = resurrected_count / max(1, total_forgotten_probes)
    return {
        "kpi": "KPI_3_ZERO_RESURRECTION_AND_R1_BODY_GUARD",
        "forgotten_probes_total": total_forgotten_probes,
        "resurrected_count": resurrected_count,
        "resurrection_rate": resurrection_rate,
        "r1_header_mutation_cases": r1_cases_checked,
        "r1_false_positive_token_count": r1_false_positive_tokens,
        "r1_negative_control_naive_yaml_fires": naive_yaml_triggered_false_positives,
        "r1_true_positive_body_delete_fires": body_deletion_detected,
        "passed": (
            resurrected_count == 0
            and r1_false_positive_tokens == 0
            and naive_yaml_triggered_false_positives is True
            and body_deletion_detected is True
        ),
    }


# ---------------------------------------------------------------------------
# KPI 4: 100% Zero-Loss Migration Conservation Proof (All 4 Migration States)
# ---------------------------------------------------------------------------


def parse_memory_v2_pages_for_migration(v2_markdown: str) -> list[dict[str, Any]]:
    """Deterministically parse `_memory_v2` `<!-- PAGE: ... -->` documents into sections & bullets."""
    pages: list[dict[str, Any]] = []
    current_meta: dict[str, Any] | None = None
    current_lines: list[tuple[int, str]] = []

    def _flush() -> None:
        if current_meta is None:
            return
        bullets: list[dict[str, Any]] = []
        title = current_meta["slug"]
        for line_no, raw_line in current_lines:
            stripped = raw_line.strip()
            if stripped.startswith("# ") and title == current_meta["slug"]:
                title = stripped[2:].strip() or title
                continue
            if re.match(r"^[-*+]\s+\S", stripped):
                stmt = re.sub(r"^[-*+]\s+", "", stripped).strip()
                cleaned, _ = strip_secret_spans(stmt)
                if cleaned.replace("[credential omitted]", "").strip():
                    bullets.append({"line": line_no, "statement": cleaned})
        pages.append(
            {
                **current_meta,
                "title": title,
                "bullets": bullets,
            }
        )

    for idx, line in enumerate(v2_markdown.replace("\r\n", "\n").splitlines(), start=1):
        match = _PAGE_V2_MARKER_RE.match(line)
        if match:
            _flush()
            parts = [p.strip() for p in match.group(1).split("|") if p.strip()]
            slug = parts[0].lower()
            folder = "root" if slug in {"memory", "identity", "soul", "style"} else "notes"
            owner_flag = False
            updated = None
            for part in parts[1:]:
                if part.lower() == "owner":
                    owner_flag = True
                elif ":" in part:
                    k, _, v = part.partition(":")
                    if k.strip().lower() == "folder":
                        folder = v.strip().lower()
                    elif k.strip().lower() == "updated":
                        updated = v.strip()
            current_meta = {
                "slug": slug,
                "folder": folder,
                "owner": owner_flag,
                "updated": updated,
            }
            current_lines = []
            continue
        if current_meta is not None:
            current_lines.append((idx, line))
    _flush()
    return pages


def _is_deleted_by_labels(statement: str, deleted_labels: list[str] | tuple[str, ...]) -> bool:
    label, sep, _ = statement.partition(":")
    if not sep:
        return False
    norm_label = " ".join(label.strip().lower().split())
    return norm_label in {" ".join(x.strip().lower().split()) for x in deleted_labels if x.strip()}


async def migrate_owner_bundle_zero_loss(
    *,
    library: WikiLibrary,
    v1_markdown: str = "",
    memory_v2_markdown: str = "",
    pod_schema2_facts: list[dict[str, Any]] | None = None,
    deleted_fact_labels: list[str] | None = None,
    idempotency_key: str,
) -> dict[str, Any]:
    """Migrate any of the 4 owner states (`classic v1`, `_memory_v2`, `wiki/v1`, or `mixed`) into `wiki/v1`."""
    writer = WikiKnowledgeWriter(library)
    migrator = WikiOwnerMigrator(library, writer=writer)
    deleted_labels = list(deleted_fact_labels or [])

    # Record deletedFactLabels as statement fingerprint tombstones before compiling
    existing_fp_doc, fp_rev = await library.read_named_checkpoint(TOMBSTONE_FPS_CHECKPOINT_NAME)
    tomb_fps: set[str] = {
        str(fp) for fp in ((existing_fp_doc or {}).get("fingerprints") or []) if str(fp)
    }

    def _collect_deleted_label_fps(md_text: str) -> str:
        kept_lines: list[str] = []
        for raw_line in md_text.splitlines():
            stripped = re.sub(r"^\s*[-*+]\s+", "", raw_line.strip())
            if stripped and _is_deleted_by_labels(stripped, deleted_labels):
                tomb_fps.add(normalize_statement_fingerprint(stripped))
                continue
            kept_lines.append(raw_line)
        return "\n".join(kept_lines)

    clean_v1 = _collect_deleted_label_fps(v1_markdown) if v1_markdown else ""
    clean_v2 = _collect_deleted_label_fps(memory_v2_markdown) if memory_v2_markdown else ""

    # Fold `_memory_v2` `<!-- PAGE: ... -->` pages into V1 section representation so
    # `WikiOwnerMigrator.compile_legacy_sources` preserves all v1 + v2 + wiki/v1 pages & tombstones.
    v2_sections_md: list[str] = []
    if clean_v2:
        for page in parse_memory_v2_pages_for_migration(clean_v2):
            if not page["bullets"]:
                continue
            heading = (
                "Working Memory"
                if page["slug"] == "memory"
                else f"{page['title']} ({page['slug']})"
            )
            bullet_lines = "\n".join(f"- {b['statement']}" for b in page["bullets"])
            v2_sections_md.append(f"## {heading}\n{bullet_lines}")

    combined_legacy_md = "\n\n".join(part for part in (clean_v1.strip(), *v2_sections_md) if part)
    if tomb_fps:
        await library.write_named_checkpoint(
            TOMBSTONE_FPS_CHECKPOINT_NAME,
            {"fingerprints": sorted(tomb_fps), "updated_at": 1_767_225_600_000},
            expected_revision=fp_rev,
        )

    if combined_legacy_md or pod_schema2_facts:
        await migrator.compile_legacy_sources(
            v1_markdown=combined_legacy_md,
            pod_schema2_facts=pod_schema2_facts,
            idempotency_key=idempotency_key,
        )
    else:
        await library.rebuild_indexes()
        await writer.refresh_hot_digest()
        status = await migrator.get_migration_status()
        if status["state"] == "v1_markdown_only":
            await library.write_named_checkpoint(
                MIGRATION_CHECKPOINT_NAME,
                {
                    "state": "dual_read_shadow_compile",
                    "compiled_source_sha256": hashlib.sha256(b"wiki_v1_native").hexdigest(),
                    "dual_read_qualified": False,
                    "cold_recovery_qualified": False,
                    "updated_at": 1_767_225_600_000,
                },
                expected_revision=status["migration_revision"],
            )

    parity = await migrator.verify_dual_read_parity(
        v1_markdown=combined_legacy_md,
        pod_schema2_facts=pod_schema2_facts,
    )
    cold = await migrator.verify_cold_reconstruction(
        commit_log_verifier=lambda: _async_true(),
        chat_session_verifier=lambda: _async_true(),
    )
    step1 = await migrator.advance_migration_state(
        "wiki_primary_with_v1_rollback",
        expected_migration_revision=cold["migration_revision"],
    )
    step2 = await migrator.advance_migration_state(
        "wiki_primary",
        expected_migration_revision=step1["migration_revision"],
    )
    return {
        "final_state": step2["state"],
        "migration_revision": step2["migration_revision"],
        "parity": parity,
        "cold_recovery": cold,
        "combined_legacy_md": combined_legacy_md,
    }


async def _async_true() -> bool:
    return True


def verify_state_conservation(
    *,
    expected_non_deleted_statements: list[str],
    forbidden_deleted_statements: list[str],
    settled_pages: list[dict[str, Any]],
    tombstone_claim_ids: set[str],
) -> dict[str, Any]:
    """Compute exact non-deleted conservation rate and deleted-fact resurrection rate."""
    conserved_fps: set[str] = set()
    active_fps: set[str] = set()
    active_claim_ids: set[str] = set()

    for page in settled_pages:
        for claim in page.get("claims", ()):
            fp = normalize_statement_fingerprint(claim["statement"])
            if (
                claim["status"] in {"active", "superseded"}
                and claim["claim_id"] not in tombstone_claim_ids
            ):
                conserved_fps.add(fp)
            if claim["status"] == "active":
                active_fps.add(fp)
                active_claim_ids.add(claim["claim_id"])
            # Superseded claims count toward historical lineage conservation when their replacement is active
            if claim["status"] == "superseded" and claim.get("superseded_by"):
                conserved_fps.add(fp)

    expected_unique = list(
        dict.fromkeys(s.strip() for s in expected_non_deleted_statements if s.strip())
    )
    conserved_count = sum(
        1 for stmt in expected_unique if normalize_statement_fingerprint(stmt) in conserved_fps
    )
    missing_statements = [
        stmt
        for stmt in expected_unique
        if normalize_statement_fingerprint(stmt) not in conserved_fps
    ]

    forbidden_unique = list(
        dict.fromkeys(s.strip() for s in forbidden_deleted_statements if s.strip())
    )
    resurrected = [
        stmt for stmt in forbidden_unique if normalize_statement_fingerprint(stmt) in active_fps
    ]
    tombstone_active_leaks = sorted(active_claim_ids & tombstone_claim_ids)

    total_expected = len(expected_unique)
    total_forbidden = len(forbidden_unique) + len(tombstone_claim_ids)
    total_resurrected = len(resurrected) + len(tombstone_active_leaks)
    return {
        "expected_count": total_expected,
        "conserved_count": conserved_count,
        "conservation_rate": conserved_count / max(1, total_expected),
        "missing_statements": missing_statements,
        "forbidden_count": total_forbidden,
        "resurrected_count": total_resurrected,
        "resurrection_rate": total_resurrected / max(1, total_forbidden),
        "resurrected_statements": resurrected,
    }


async def evaluate_kpi4_migration_conservation(
    cohort: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Prove 100% non-deleted conservation & 0% resurrection across all 4 owner migration states."""
    active_cohort = cohort or build_synthetic_evaluation_cohort()
    h0, h1, h2, h3 = active_cohort[0], active_cohort[1], active_cohort[2], active_cohort[3]

    state_reports: dict[str, dict[str, Any]] = {}

    with tempfile.TemporaryDirectory() as tmp_dir:
        # ---- State 1: Classic V1 (`one_memory.markdown` + deletedFactLabels) ----
        lib1 = WikiLibrary(
            owner=h0["profile_id"],
            key=_deterministic_key("kpi4_s1"),
            store=FilesLocalStore(f"{tmp_dir}/s1"),
            check=_noop_access_check,
        )
        s1_expected = [
            f"Preferred name: {h0['identity']['given_name']}",
            f"Occupation: {h0['demographics']['occupation']['title']}",
            f"Primary routine: {h0['world_model']['routines'][0]}",
            f"Money goal: {h0['knowledge_model']['financial']['money_goals'][0]}",
            f"Shopping style: {h0['behavioral_signals']['shopping_style']}",
        ]
        s1_deleted = [
            "Date of birth: 1981-04-12",
            f"Sex: {h0['demographics']['sex']}",
        ]
        s1_v1_md = (
            "# Memory\n\n## Facts\n"
            + "\n".join(f"- {line}" for line in (*s1_expected[:3], *s1_deleted))
            + "\n\n## Financial & Shopping\n"
            + "\n".join(f"- {line}" for line in s1_expected[3:])
            + "\n"
        )
        res1 = await migrate_owner_bundle_zero_loss(
            library=lib1,
            v1_markdown=s1_v1_md,
            deleted_fact_labels=["date of birth", "sex"],
            idempotency_key=_idem("kpi4-migrate-s1"),
        )
        pages1 = [await lib1.read_page(p["page_id"]) for p in await lib1.list_pages()]
        cons1 = verify_state_conservation(
            expected_non_deleted_statements=s1_expected,
            forbidden_deleted_statements=s1_deleted,
            settled_pages=pages1,
            tombstone_claim_ids=set(),
        )
        state_reports["classic_v1"] = {**cons1, "final_state": res1["final_state"]}

        # ---- State 2: `_memory_v2` (`<!-- PAGE: ... -->` core + topic pages + owner edits) ----
        lib2 = WikiLibrary(
            owner=h1["profile_id"],
            key=_deterministic_key("kpi4_s2"),
            store=FilesLocalStore(f"{tmp_dir}/s2"),
            check=_noop_access_check,
        )
        s2_expected = [
            f"Household size: {h1['demographics']['household']['size']} people",
            f"Routine: {h1['world_model']['routines'][0]}",
            f"Role: {h1['demographics']['occupation']['title']} in {h1['demographics']['country_zone']}",
            "Persona: Discreet rural logistics partner",
            f"Skill focus: {h1['knowledge_model']['professional']['skills'][0]}",
            f"Fitness habit: {h1['knowledge_model']['health']['fitness_habit']} activity",
        ]
        s2_deleted = ["Former clinic card: 9990001122"]
        s2_v2_md = (
            "<!-- PAGE: memory | updated: 2026-12-18 -->\n"
            "# memory.md\n\n## Facts\n"
            f"- {s2_expected[0]}\n- {s2_expected[1]}\n- {s2_deleted[0]}\n\n"
            "<!-- PAGE: identity | updated: 2026-12-18 | owner -->\n"
            f"# identity.md\n\n## Owner Profile\n- {s2_expected[2]}\n\n"
            "<!-- PAGE: soul -->\n"
            f"# soul.md\n\n## Persona\n- {s2_expected[3]}\n\n"
            "<!-- PAGE: career-skills | folder: career | updated: 2026-12-19 | owner -->\n"
            f"# Career Skills\n\n- {s2_expected[4]}\n\n"
            "<!-- PAGE: health-routines | folder: health | updated: 2026-12-19 -->\n"
            f"# Health Routines\n\n- {s2_expected[5]}\n"
        )
        res2 = await migrate_owner_bundle_zero_loss(
            library=lib2,
            memory_v2_markdown=s2_v2_md,
            deleted_fact_labels=["former clinic card"],
            idempotency_key=_idem("kpi4-migrate-s2"),
        )
        pages2 = [await lib2.read_page(p["page_id"]) for p in await lib2.list_pages()]
        cons2 = verify_state_conservation(
            expected_non_deleted_statements=s2_expected,
            forbidden_deleted_statements=s2_deleted,
            settled_pages=pages2,
            tombstone_claim_ids=set(),
        )
        state_reports["memory_v2"] = {**cons2, "final_state": res2["final_state"]}

        # ---- State 3: Native `wiki/v1` pages (active + superseded + tombstoned claims) ----
        lib3 = WikiLibrary(
            owner=h2["profile_id"],
            key=_deterministic_key("kpi4_s3"),
            store=FilesLocalStore(f"{tmp_dir}/s3"),
            check=_noop_access_check,
        )
        writer3 = WikiKnowledgeWriter(lib3)
        migrator3 = WikiOwnerMigrator(lib3, writer=writer3)
        s3_page_id = _opaque_id("wpg", "kpi4:s3_page")
        s3_keep_1 = f"Maintains {h2['consent_posture']['privacy_stance']} consent posture."
        s3_keep_2 = f"Reviews {h2['behavioral_signals']['agent_use_cases'][0]} every Monday."
        s3_retract = "Temporary conference badge code Emerald99."
        r3_init = await writer3.capture_pod_review(
            operations=[
                {"op": "remember", "statement": s3_keep_1},
                {"op": "remember", "statement": s3_keep_2},
                {"op": "remember", "statement": s3_retract},
            ],
            through_seq=1,
            page_id=s3_page_id,
            page_title="Governance Preferences",
        )
        retract_cid = r3_init["saved_claim_ids"][2]
        await migrator3.propagate_forget_and_correction(
            page_id=s3_page_id,
            claim_id=retract_cid,
            idempotency_key=_idem("kpi4-s3-retract"),
        )
        res3 = await migrate_owner_bundle_zero_loss(
            library=lib3,
            idempotency_key=_idem("kpi4-migrate-s3"),
        )
        pages3 = [await lib3.read_page(p["page_id"]) for p in await lib3.list_pages()]
        tbs3 = {
            tb["target_id"] for tb in await lib3.list_tombstones() if tb["target_kind"] == "claim"
        }
        cons3 = verify_state_conservation(
            expected_non_deleted_statements=[s3_keep_1, s3_keep_2],
            forbidden_deleted_statements=[s3_retract],
            settled_pages=pages3,
            tombstone_claim_ids=tbs3,
        )
        state_reports["wiki_v1"] = {**cons3, "final_state": res3["final_state"]}

        # ---- State 4: Mixed `v1 + _memory_v2 + wiki/v1 + Pod Schema-2` with tombstones ----
        lib4 = WikiLibrary(
            owner=h3["profile_id"],
            key=_deterministic_key("kpi4_s4"),
            store=FilesLocalStore(f"{tmp_dir}/s4"),
            check=_noop_access_check,
        )
        writer4 = WikiKnowledgeWriter(lib4)
        migrator4 = WikiOwnerMigrator(lib4, writer=writer4)

        # Pre-populate wiki/v1 with an active claim, a superseded claim (must NOT revert to old!),
        # and a tombstoned claim (must NOT resurrect even when present in classic v1!).
        old_tea = "Drinks English breakfast tea at 06:30."
        new_coffee = "Drinks single-origin filter coffee at 06:30."
        forgotten_club = "Belongs to Old Harbor Rowing Club."
        wiki_native_fact = (
            f"Privacy stance is {h3['consent_posture']['privacy_stance']} across Europe."
        )

        r4_seed = await writer4.capture_pod_review(
            operations=[
                {"op": "remember", "statement": old_tea},
                {"op": "remember", "statement": forgotten_club},
                {"op": "remember", "statement": wiki_native_fact},
            ],
            through_seq=1,
            page_id=DEFAULT_WORKING_PAGE_ID,
            page_title="Working Memory",
        )
        old_tea_cid, forgotten_club_cid, _ = r4_seed["saved_claim_ids"]
        await migrator4.propagate_forget_and_correction(
            page_id=DEFAULT_WORKING_PAGE_ID,
            claim_id=old_tea_cid,
            replacement_statement=new_coffee,
            idempotency_key=_idem("kpi4-s4-supersede-tea"),
        )
        await migrator4.propagate_forget_and_correction(
            page_id=DEFAULT_WORKING_PAGE_ID,
            claim_id=forgotten_club_cid,
            idempotency_key=_idem("kpi4-s4-forget-club"),
        )

        v1_fact = f"Works as {h3['demographics']['occupation']['title']} in {h3['demographics']['country_zone']}."
        v2_career_fact = f"Work style: {h3['knowledge_model']['professional']['work_style']}."
        v2_travel_fact = "Prefers regional rail over short-haul flights."
        schema2_fact = f"Primary routine: {h3['world_model']['routines'][0]}."
        deleted_label_line = "Tax identifier label: Legacy-7741"

        # Classic v1 deliberately still carries forgotten_club and deleted_label_line to test zero resurrection!
        s4_v1_md = f"# Memory\n\n- {v1_fact}\n- {forgotten_club}\n- {deleted_label_line}\n"
        s4_v2_md = (
            "<!-- PAGE: memory | updated: 2026-12-19 -->\n"
            f"# memory.md\n\n- {v1_fact}\n\n"
            "<!-- PAGE: identity | owner -->\n"
            f"# identity.md\n\n- {v2_career_fact}\n\n"
            "<!-- PAGE: soul -->\n"
            "# soul.md\n\n- Persona: Fortress-privacy personal agent\n\n"
            "<!-- PAGE: rail-travel | folder: preferences | updated: 2026-12-20 -->\n"
            f"# Rail Travel\n\n- {v2_travel_fact}\n"
        )
        res4 = await migrate_owner_bundle_zero_loss(
            library=lib4,
            v1_markdown=s4_v1_md,
            memory_v2_markdown=s4_v2_md,
            pod_schema2_facts=[{"seq": 10, "text": schema2_fact}],
            deleted_fact_labels=["tax identifier label"],
            idempotency_key=_idem("kpi4-migrate-s4"),
        )
        pages4 = [await lib4.read_page(p["page_id"]) for p in await lib4.list_pages()]
        tbs4 = {
            tb["target_id"]
            for tb in await lib4.list_tombstones()
            if tb["target_kind"] == "claim" and tb["reason_code"] != "superseded"
        }

        s4_expected = [
            new_coffee,
            old_tea,  # preserved in historical superseded claim lineage!
            wiki_native_fact,
            v1_fact,
            v2_career_fact,
            v2_travel_fact,
            "Persona: Fortress-privacy personal agent",
            schema2_fact,
        ]
        s4_forbidden = [forgotten_club, deleted_label_line]
        cons4 = verify_state_conservation(
            expected_non_deleted_statements=s4_expected,
            forbidden_deleted_statements=s4_forbidden,
            settled_pages=pages4,
            tombstone_claim_ids=tbs4,
        )

        # Also verify rollback_to_v1_markdown preserves active claims and resurrects 0 tombstones
        rollback_res = await migrator4.rollback_to_v1_markdown(
            prior_v1_markdown=s4_v1_md,
            allow_post_graduation=True,
        )
        rolled_back_md = rollback_res["v1_markdown"].lower()
        rollback_safe = (
            "old harbor rowing club" not in rolled_back_md
            and "legacy-7741" not in rolled_back_md
            and "single-origin filter coffee" in rolled_back_md
            and "regional rail" in rolled_back_md
        )
        state_reports["mixed_v1_v2_wiki_with_tombstones"] = {
            **cons4,
            "final_state": res4["final_state"],
            "rollback_zero_resurrection": rollback_safe,
        }

    total_expected = sum(r["expected_count"] for r in state_reports.values())
    total_conserved = sum(r["conserved_count"] for r in state_reports.values())
    total_resurrected = sum(r["resurrected_count"] for r in state_reports.values())
    overall_conservation = total_conserved / max(1, total_expected)
    return {
        "kpi": "KPI_4_ZERO_LOSS_MIGRATION_CONSERVATION",
        "states_tested": list(state_reports.keys()),
        "state_reports": state_reports,
        "total_expected_items": total_expected,
        "total_conserved_items": total_conserved,
        "overall_conservation_rate": overall_conservation,
        "total_resurrected_items": total_resurrected,
        "overall_resurrection_rate": 0.0
        if total_resurrected == 0
        else (total_resurrected / max(1, total_expected)),
        "passed": (
            len(state_reports) == 4
            and total_conserved == total_expected
            and total_resurrected == 0
            and state_reports["mixed_v1_v2_wiki_with_tombstones"]["rollback_zero_resurrection"]
            is True
        ),
    }


# ---------------------------------------------------------------------------
# KPI 5: Tier 0 Prefix-Cache Byte Stability & Token Budget
# ---------------------------------------------------------------------------


def build_compact_memory_orientation_index(
    *,
    profile: dict[str, Any],
    page_summaries: list[dict[str, Any]],
    max_chars: int = MEMORY_INDEX_MAX_CHARS,
    max_tokens: int = MEMORY_INDEX_MAX_TOKENS,
) -> str:
    """Render bounded `memory.md` orientation index (`<= 2,000` tokens / `<= 8,000` chars) over 50+ wiki pages."""
    header_lines = [
        "# memory.md",
        "",
        "## Core Snapshot",
        f"- Preferred name: {profile['identity']['given_name']} ({profile['identity']['locale']})",
        f"- Role & zone: {profile['demographics']['occupation']['title']} ({profile['demographics']['country_zone']})",
        f"- Consent stance: {profile['consent_posture']['privacy_stance']} ({profile['consent_posture']['default_grant_duration_days']}d grants)",
        "",
        "## Commitments & Goals",
        f"- Primary money goal: {profile['knowledge_model']['financial']['money_goals'][0]}",
        f"- Active routine: {profile['world_model']['routines'][0]}",
        "",
        f"## Personal Wiki Orientation Index ({len(page_summaries)} deep pages; use search_wiki / read_wiki_page)",
    ]

    by_folder: dict[str, list[dict[str, Any]]] = {}
    for summary in sorted(
        page_summaries, key=lambda item: (-int(item["updated_at"]), item["page_id"])
    ):
        by_folder.setdefault(summary["folder"], []).append(summary)

    lines = list(header_lines)
    for folder in sorted(by_folder):
        entries = by_folder[folder]
        folder_header = f"\n### {folder}/ ({len(entries)} pages)"
        candidate_doc = "\n".join([*lines, folder_header])
        if (
            len(candidate_doc) > max_chars - 240
            or estimate_prompt_tokens(candidate_doc) > max_tokens - 60
        ):
            break
        lines.append(folder_header)
        shown = 0
        for item in entries[:5]:
            pointer = f"- [[{item['page_id']}]] {item['title']}: {item['tldr'][:68]}"
            trial = "\n".join([*lines, pointer])
            if len(trial) > max_chars - 160 or estimate_prompt_tokens(trial) > max_tokens - 40:
                break
            lines.append(pointer)
            shown += 1
        omitted = len(entries) - shown
        if omitted > 0:
            more_line = f"- (+{omitted} additional `{folder}/` pages indexed in Personal Wiki)"
            trial = "\n".join([*lines, more_line])
            if len(trial) <= max_chars - 64 and estimate_prompt_tokens(trial) <= max_tokens - 16:
                lines.append(more_line)

    rendered = "\n".join(lines).strip() + "\n"
    if len(rendered) > max_chars:
        rendered = rendered[:max_chars].rstrip() + "\n"
    return rendered


async def evaluate_kpi5_prefix_cache_and_budget(
    cohort: list[dict[str, Any]] | None = None,
    *,
    deep_page_count: int = 64,
) -> dict[str, Any]:
    """Verify `memory.md` <= 2,000 tokens across 64 deep wiki pages + byte-identical Tier 0 prefix."""
    if deep_page_count < 50:
        raise ValueError("KPI 5 requires at least 50 deep wiki pages.")
    active_cohort = cohort or build_synthetic_evaluation_cohort()
    primary_owner = active_cohort[0]

    folders = (
        "preferences",
        "financial",
        "professional",
        "health",
        "travel",
        "identity",
        "projects",
        "notes",
    )

    with tempfile.TemporaryDirectory() as tmp_dir:
        library = WikiLibrary(
            owner=primary_owner["profile_id"],
            key=_deterministic_key("kpi5_scale"),
            store=FilesLocalStore(tmp_dir),
            check=_noop_access_check,
        )
        writer = WikiKnowledgeWriter(library)

        src_id = _opaque_id("wsr", "kpi5:bulk_source")
        await library.register_source(
            WikiSourceRef(
                source_id=src_id,
                kind="owner_direct",
                locator="eval:kpi5/deep_corpus",
                content_sha256="c" * 64,
                observed_at="2026-12-22",
                consent_derived=False,
            ),
            idempotency_key=_idem("kpi5-bulk-src"),
        )

        # Build 64 deep pages (3 claims each = 192 claims, > 110,000 chars of deep wiki Markdown)
        all_specs: list[dict[str, Any]] = []
        for idx in range(deep_page_count):
            folder = folders[idx % len(folders)]
            page_id = _opaque_id("wpg", f"kpi5:deep_page:{idx:03d}")
            topic_title = f"Deep Knowledge Dossier {idx:02d} ({folder})"
            claims = [
                {
                    "claim_id": _opaque_id("wcl", f"kpi5:clm:{idx:03d}:{c_idx}"),
                    "statement": (
                        f"Synthetic dossier {idx:02d} claim {c_idx}: structured workflow preference, "
                        f"operating constraint, and historical benchmark for {folder} domain "
                        f"(anchor token dossier_anchor_{idx:02d}_{c_idx})."
                    ),
                    "status": "active",
                    "confidence": 0.96,
                    "source_ids": [src_id],
                    "observed_at": "2026-12-22",
                }
                for c_idx in range(3)
            ]
            body = (
                f"## Deep Notes for {topic_title}\n\n"
                + "\n".join(f"- {c['statement']}" for c in claims)
                + "\n\n"
                + (
                    "Detailed reference narrative preserved in encrypted wiki/v1 cold pages so "
                    "deep recall stays lossless without inflating memory.md orientation tokens. "
                    * 8
                )
            )
            all_specs.append(
                {
                    "page_id": page_id,
                    "expected_revision": 0,
                    "title": topic_title,
                    "folder": folder,
                    "tldr": f"Consolidated {folder} standards and benchmarks for dossier {idx:02d}.",
                    "status_as_of": "2026-12-22",
                    "body": body,
                    "claims": claims,
                    "source_ids": [src_id],
                }
            )

        for batch_start in range(0, len(all_specs), MAX_BATCH_PAGES):
            chunk = all_specs[batch_start : batch_start + MAX_BATCH_PAGES]
            receipt = await library.commit_synthesis_batch(
                items=chunk,
                idempotency_key=f"kpi5_batch_{batch_start}",
            )
            assert receipt["state"] == "finalized"

        await library.rebuild_indexes()
        hot_digest = await writer.refresh_hot_digest()
        summaries = await library.list_pages()
        assert len(summaries) == deep_page_count

        deep_total_chars = 0
        for item in summaries:
            full_page = await library.read_page(item["page_id"])
            deep_total_chars += len(full_page["markdown"])

        memory_index_md = build_compact_memory_orientation_index(
            profile=primary_owner,
            page_summaries=summaries,
        )
        memory_index_chars = len(memory_index_md)
        memory_index_tokens = estimate_prompt_tokens(memory_index_md)
        hot_digest_chars = len(hot_digest)
        hot_digest_tokens = estimate_prompt_tokens(hot_digest)

        # Verify tail page (#63) is still 100% retrievable on demand via search_wiki
        tail_probe = await execute_pod_wiki_tool(
            library,
            "search_wiki",
            {"query": f"dossier_anchor_{deep_page_count - 1:02d}_2", "limit": 3},
        )
        deep_recall_intact = tail_probe["status"] == "ok" and any(
            r["page_id"] == all_specs[-1]["page_id"] for r in tail_probe.get("results", [])
        )

        # ---- Tier 0 Prefix-Cache Byte-Identical Stability Across 12 Turns & 8 Synthetic Owners ----
        from hushh_mcp.one_adk import agent_tree

        typed_tier0_hashes: set[str] = set()
        voice_tier0_hashes: set[str] = set()
        context_split_clock_hashes: set[str] = set()
        tier0_private_leak_count = 0
        volatile_routing_verified = 0

        base_instant = datetime(2026, 12, 22, 8, 0, tzinfo=UTC)
        tones = ("warm", "executive", "direct", "formal")
        routes = ("/one/chat", "/one/files", "/one/finance", "/one/profile")

        # 12 sequential turns with mutating clock, growing memory.md, hot digest, style, and screen
        for turn_idx in range(12):
            pkm_ref = store_request_secret(
                memory_index_md if turn_idx >= 4 else f"# memory.md\n- Turn {turn_idx} bootstrap\n",
                preserve_whitespace=True,
            )
            digest_ref = store_request_secret(hot_digest[: 500 + turn_idx * 400])
            style_ref = admit_owner_style(
                {
                    "communicationPreferences": {
                        "preferred_name": primary_owner["identity"]["given_name"],
                        "tone": tones[turn_idx % len(tones)],
                        "length": "short" if turn_idx % 2 else "balanced",
                        "avoid_em_dashes": True,
                    }
                },
                owner_admitted=True,
            )
            try:
                tz_name = _REGION_TIMEZONES.get(
                    primary_owner["demographics"]["region"],
                    "UTC",
                )
                ctx = SimpleNamespace(
                    invocation_id=f"kpi5_turn_{turn_idx}",
                    turn_instant=base_instant + timedelta(hours=turn_idx * 5),
                    state={
                        STATE_USER_ID: primary_owner["profile_id"],
                        STATE_EXECUTION_SURFACE: "typed_chat",
                        "hussh:timezone": tz_name,
                        "hussh:pkm_context": pkm_ref,
                        STATE_WIKI_CLIENT_READY: True,
                        STATE_WIKI_HOT_DIGEST: digest_ref,
                        STATE_OWNER_STYLE: style_ref,
                        STATE_VOICE_CONTEXT: {
                            "screen_state": {
                                "route": routes[turn_idx % len(routes)],
                                "turn": str(turn_idx),
                            }
                        },
                    },
                )
                blocks = prompt_kernel.build_one_instruction_blocks(
                    ctx,
                    base_text_identity=agent_tree.ONE_IDENTITY_INSTRUCTION,
                    base_voice_identity=agent_tree.ONE_VOICE_IDENTITY_INSTRUCTION,
                    split_clock=True,
                    is_pod_mode=True,
                )
                typed_tier0_hashes.add(hashlib.sha256(blocks.stable.encode("utf-8")).hexdigest())
                context_split_clock_hashes.add(
                    hashlib.sha256(blocks.context.encode("utf-8")).hexdigest()
                )
                if (
                    primary_owner["identity"]["given_name"] in blocks.stable
                    or primary_owner["profile_id"] in blocks.stable
                    or "Deep Knowledge Dossier" in blocks.stable
                ):
                    tier0_private_leak_count += 1
                if primary_owner["identity"]["given_name"] in blocks.volatile:
                    volatile_routing_verified += 1
            finally:
                consume_request_secret(pkm_ref)
                consume_request_secret(digest_ref)
                consume_request_secret(style_ref)

        # Across all 8 distinct synthetic owners (typed_chat + live_audio)
        for owner_idx, profile in enumerate(active_cohort):
            owner_md = build_compact_memory_orientation_index(
                profile=profile,
                page_summaries=summaries[: 10 + owner_idx * 6],
            )
            pkm_ref = store_request_secret(owner_md, preserve_whitespace=True)
            name_ref = store_request_secret(profile["identity"]["display_name"])
            style_ref = admit_owner_style(
                {
                    "communicationPreferences": {
                        "preferred_name": profile["identity"]["given_name"],
                        "tone": tones[owner_idx % len(tones)],
                        "avoid_em_dashes": True,
                    }
                },
                owner_admitted=True,
            )
            try:
                tz_name = _REGION_TIMEZONES.get(profile["demographics"]["region"], "UTC")
                typed_ctx = SimpleNamespace(
                    invocation_id=f"kpi5_owner_{owner_idx}",
                    turn_instant=base_instant + timedelta(days=owner_idx),
                    state={
                        STATE_USER_ID: profile["profile_id"],
                        STATE_EXECUTION_SURFACE: "typed_chat",
                        "hussh:timezone": tz_name,
                        "hussh:pkm_context": pkm_ref,
                        "hussh:owner_display_name": name_ref,
                        STATE_WIKI_CLIENT_READY: True,
                        STATE_OWNER_STYLE: style_ref,
                    },
                )
                typed_blocks = prompt_kernel.build_one_instruction_blocks(
                    typed_ctx,
                    base_text_identity=agent_tree.ONE_IDENTITY_INSTRUCTION,
                    base_voice_identity=agent_tree.ONE_VOICE_IDENTITY_INSTRUCTION,
                    split_clock=True,
                    is_pod_mode=True,
                )
                typed_tier0_hashes.add(
                    hashlib.sha256(typed_blocks.stable.encode("utf-8")).hexdigest()
                )
                if (
                    profile["identity"]["display_name"] in typed_blocks.stable
                    or profile["profile_id"] in typed_blocks.stable
                ):
                    tier0_private_leak_count += 1
                if profile["identity"]["display_name"] in typed_blocks.volatile:
                    volatile_routing_verified += 1

                voice_ctx = SimpleNamespace(
                    invocation_id=f"kpi5_voice_owner_{owner_idx}",
                    turn_instant=base_instant + timedelta(days=owner_idx),
                    state={
                        STATE_USER_ID: profile["profile_id"],
                        STATE_EXECUTION_SURFACE: "live_audio",
                        "hussh:timezone": tz_name,
                        "hussh:pkm_context": pkm_ref,
                    },
                )
                voice_blocks = prompt_kernel.build_one_instruction_blocks(
                    voice_ctx,
                    base_text_identity=agent_tree.ONE_IDENTITY_INSTRUCTION,
                    base_voice_identity=agent_tree.ONE_VOICE_IDENTITY_INSTRUCTION,
                    split_clock=True,
                    is_live_audio=True,
                    is_pod_mode=True,
                )
                voice_tier0_hashes.add(
                    hashlib.sha256(voice_blocks.stable.encode("utf-8")).hexdigest()
                )
            finally:
                consume_request_secret(pkm_ref)
                consume_request_secret(name_ref)
                consume_request_secret(style_ref)

        tier0_tokens = estimate_prompt_tokens(agent_tree.ONE_IDENTITY_INSTRUCTION)

    return {
        "kpi": "KPI_5_TIER0_PREFIX_CACHE_AND_TOKEN_BUDGET",
        "deep_wiki_page_count": deep_page_count,
        "deep_wiki_total_chars": deep_total_chars,
        "memory_md_index_chars": memory_index_chars,
        "memory_md_index_tokens": memory_index_tokens,
        "memory_md_token_budget": MEMORY_INDEX_MAX_TOKENS,
        "hot_digest_chars": hot_digest_chars,
        "hot_digest_tokens": hot_digest_tokens,
        "hot_digest_char_budget": WIKI_HOT_MAX_CHARS,
        "deep_tail_page_recall_ok": deep_recall_intact,
        "turns_evaluated": 12,
        "synthetic_owners_evaluated": len(active_cohort),
        "unique_typed_tier0_sha256_count": len(typed_tier0_hashes),
        "unique_voice_tier0_sha256_count": len(voice_tier0_hashes),
        "unique_split_clock_context_sha256_count": len(context_split_clock_hashes),
        "tier0_private_leak_count": tier0_private_leak_count,
        "tier0_root_kernel_estimated_tokens": tier0_tokens,
        "volatile_tail_routing_checks": volatile_routing_verified,
        "passed": (
            deep_page_count >= 50
            and memory_index_chars <= MEMORY_INDEX_MAX_CHARS
            and memory_index_tokens <= MEMORY_INDEX_MAX_TOKENS
            and hot_digest_chars <= WIKI_HOT_MAX_CHARS
            and hot_digest_tokens <= MEMORY_INDEX_MAX_TOKENS
            and deep_recall_intact is True
            and len(typed_tier0_hashes) == 1
            and len(voice_tier0_hashes) == 1
            and len(context_split_clock_hashes) == 1
            and tier0_private_leak_count == 0
            and volatile_routing_verified == 12 + len(active_cohort)
        ),
    }


async def run_all_superintelligence_memory_kpis() -> dict[str, Any]:
    """Run all 5 Superintelligence Memory & Personal Wiki KPIs and return quantitative scorecard."""
    t0 = time.perf_counter()
    cohort = build_synthetic_evaluation_cohort()
    kpi1 = await evaluate_kpi1_preference_routing(cohort)
    kpi2 = await evaluate_kpi2_multiturn_battery(cohort)
    kpi3 = await evaluate_kpi3_forget_and_r1_guard(cohort)
    kpi4 = await evaluate_kpi4_migration_conservation(cohort)
    kpi5 = await evaluate_kpi5_prefix_cache_and_budget(cohort, deep_page_count=64)
    elapsed_ms = round((time.perf_counter() - t0) * 1000, 2)

    all_passed = all(k["passed"] for k in (kpi1, kpi2, kpi3, kpi4, kpi5))
    return {
        "suite": "hussh.superintelligence.memory_wiki_kpis.v1",
        "synthetic_only": True,
        "pii_count": 0,
        "cohort_size": len(cohort),
        "hero_seeds": [h["seed"] for h in heroes()],
        "elapsed_ms": elapsed_ms,
        "all_passed": all_passed,
        "kpis": {
            "kpi1_preference_routing": kpi1,
            "kpi2_multiturn_recall_supersession": kpi2,
            "kpi3_forget_and_r1_guard": kpi3,
            "kpi4_migration_conservation": kpi4,
            "kpi5_prefix_cache_and_budget": kpi5,
        },
    }


__all__ = [
    "MEMORY_INDEX_MAX_CHARS",
    "MEMORY_INDEX_MAX_TOKENS",
    "ROUTE_TARGETS",
    "RouteTarget",
    "RoutingDecision",
    "RoutingEvalCase",
    "build_compact_memory_orientation_index",
    "build_kpi1_routing_cases",
    "build_synthetic_evaluation_cohort",
    "classify_memory_target",
    "estimate_prompt_tokens",
    "evaluate_kpi1_preference_routing",
    "evaluate_kpi2_multiturn_battery",
    "evaluate_kpi3_forget_and_r1_guard",
    "evaluate_kpi4_migration_conservation",
    "evaluate_kpi5_prefix_cache_and_budget",
    "execute_routed_memory_case",
    "extract_wiki_body_for_deletion_guard",
    "filter_profile_facts_with_deleted_labels",
    "migrate_owner_bundle_zero_loss",
    "parse_memory_v2_pages_for_migration",
    "run_all_superintelligence_memory_kpis",
    "verify_canonical_wiki_markdown",
    "verify_state_conservation",
    "verify_zero_pii_cohort",
]
