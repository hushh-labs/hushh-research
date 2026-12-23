# hushh_mcp/constants.py

from __future__ import annotations

import re
from collections.abc import Sequence
from enum import Enum
from typing import Mapping, Optional

# ==================== Consent Scopes ====================


class ConsentScope(str, Enum):
    """
    Consent scopes for MCP-compliant data access.

    Design Principles:
    - VAULT_OWNER grants full PKM access (user's own data)
    - Dynamic attr.{domain}.{key} scopes are validated via DynamicScopeGenerator
    - Static operation scopes are defined in this enum

    Dynamic Scopes (NOT in enum - validated dynamically):
    - attr.{domain}.{attribute} - e.g., attr.financial.holdings
    - attr.{domain}.* - Wildcard for entire domain
    """

    # ==================== VAULT OWNER (Full Access) ====================
    # "Master Scope" granted ONLY via BYOK login.
    # Never granted to external agents.
    VAULT_OWNER = "vault.owner"

    # ==================== PORTFOLIO OPERATIONS ====================
    PORTFOLIO_IMPORT = "portfolio.import"
    BROKERAGE_TRANSFER_WRITE = "brokerage.transfer.write"

    # ==================== PKM OPERATIONS ====================
    # Internal projection authorities. Never expose these through developer
    # scope discovery or accept them from an external consent request.
    PKM_READ = "pkm.read"
    PKM_WRITE = "pkm.write"

    # ==================== AGENT OPERATIONS ====================
    # Invocation is control-plane authority only. It may create or resume a One
    # task, but it never grants PKM reads, specialist data access, or mutations.
    CAP_ONE_INVOKE = "cap.one.invoke"

    AGENT_KAI_ANALYZE = "agent.kai.analyze"

    # Cards specialist invocation. Control-plane only: it never authorizes a
    # read of the reserved wallet PKM domain, whose data leaves the
    # vault solely through client-side decryption or an explicit attr.* grant.
    AGENT_WALLET_MANAGE = "agent.wallet.manage"

    AGENT_NAV_REVIEW = "agent.nav.review"

    AGENT_KYC_PROCESS = "agent.kyc.process"
    AGENT_KYC_REDRAFT_LLM = "agent.kyc.redraft.llm"
    AGENT_KYC_DISCLOSE_LLM = "agent.kyc.disclose.llm"

    # ==================== LIVE LOCATION CAPABILITIES ====================
    # Capability scopes for One Location Agent. These are workflow/action
    # scopes, not durable attr.location.* PKM scopes.
    CAP_LOCATION_LIVE_SHARE = "cap.location.live.share"
    CAP_LOCATION_LIVE_VIEW = "cap.location.live.view"
    CAP_LOCATION_COMMAND_READ = "cap.location.command.read"
    CAP_LOCATION_LIVE_REQUEST = "cap.location.live.request"
    CAP_LOCATION_LIVE_REVOKE = "cap.location.live.revoke"
    CAP_LOCATION_LIVE_REFER_REQUEST = "cap.location.live.refer_request"

    # ==================== NEARBY PRESENCE CAPABILITIES ====================
    # Short-lived, explicit nearby-check-in scopes. These never authorize a
    # recipient-scoped live-location grant and are not externally requestable.
    CAP_LOCATION_NEARBY_PUBLISH = "cap.location.nearby.publish"
    CAP_LOCATION_NEARBY_DISCOVER = "cap.location.nearby.discover"
    CAP_LOCATION_NEARBY_REVOKE = "cap.location.nearby.revoke"

    # ==================== PLACE RATING CAPABILITIES ====================
    # Rating a place the caller was recorded at. These authorize the only
    # durable person-to-venue link in One Location, so they are deliberately
    # separate from the nearby triple above: holding a nearby scope must never
    # imply permission to leave a permanent record of having been somewhere.
    # Not externally requestable.
    CAP_LOCATION_PLACE_RATING_PUBLISH = "cap.location.place_rating.publish"
    CAP_LOCATION_PLACE_RATING_DISCOVER = "cap.location.place_rating.discover"
    CAP_LOCATION_PLACE_RATING_REVOKE = "cap.location.place_rating.revoke"

    # ==================== CONTACT DISCOVERY ====================
    # Matching an address book against the user directory. Declared here so the
    # capability has a name the consent surface can show and an audit row can
    # carry -- until now, the single most identity-revealing query in the
    # product was the only one with no scope attached to it at all.
    #
    # NOT yet enforced on `POST /api/marketplace/contacts/match`. That route
    # authenticates with a Firebase ID token, and every shipped client -- web,
    # iOS and Android -- calls it that way, so requiring a consent token here
    # would break contact sync on all three the moment it deployed. Making this
    # a hard gate is a coordinated client change, and it should be one rather
    # than a silent outage.
    CAP_CONTACT_DISCOVERY = "cap.contact.discovery"
    # Registered in `_STATIC_SCOPE_META` (hushh_mcp/consent/scope_helpers.py) so
    # the consent surface renders a sentence rather than title-casing the raw
    # handle into "Cap Contact Discovery".

    # ==================== POD DATA DOOR READ CAPABILITIES ====================
    # Read-only capability scopes that let a KEYLESS per-person pod READ a
    # DB-backed specialist THROUGH the hub broker (the pod data door, see
    # hushh_mcp/services/pod_data_door.py). Each is the narrow, owner-revocable,
    # Nav-narrated scope the relay mints per turn with a short TTL and couriers to
    # the pod; the broker re-validates it and runs one fixed read-only read. They
    # are deliberately distinct from vault.owner (which the relay never hands a
    # pod) and from the write/action capabilities: a VIEW scope can only read a
    # fail-closed projection, never mutate. `cap.location.live.view` was the first
    # such door; these open the next ones named in the north-star's staged
    # door-by-door plan (email, calendar) plus finance CONNECTION STATUS (never the
    # vault-gated portfolio itself, which no hub-run read can decrypt).
    CAP_EMAIL_INBOX_VIEW = "cap.email.inbox.view"
    CAP_CALENDAR_EVENTS_VIEW = "cap.calendar.events.view"
    CAP_FINANCE_CONNECTIONS_VIEW = "cap.finance.connections.view"

    # Owner-approved inference over the linked Puppy One device relay. This
    # authorizes model inference only; it never grants vault, shell, or tool
    # execution authority.
    CAP_PUPPY_INFERENCE = "cap.puppy.inference"

    # Owner consent for the person's OWN provider (Vertex Memory Bank in their
    # project) to process agent memory: generate from a turn, retrieve on recall.
    # Provider-derived memory has its own processing boundary (AGENTS.md doctrine
    # 1); a sealed log under pod custody does not imply the provider may read it.
    # Without a recorded consent the pod never calls memories:generate or
    # memories:retrieve. Never a vault, PKM or action authority.
    CAP_MEMORY_PROVIDER_PROCESS = "cap.memory.provider.process"

    # ============ MARKETPLACE / PERSONAL INFORMATION AGENT CAPABILITIES ============
    # Capability scopes for the One Personal Information Agent — the marketplace
    # chatbot that lets an owner query, publish, and manage their own PKM data
    # slices. Workflow/action scopes, not durable attr.* PKM scopes. VIEW is
    # read-only; MANAGE gates owner-confirmed publication and access changes.
    CAP_PKM_MARKETPLACE_VIEW = "cap.pkm.marketplace.view"
    CAP_PKM_MARKETPLACE_MANAGE = "cap.pkm.marketplace.manage"

    # ==================== INTERNAL AGENT-RUNTIME CAPABILITIES ====================
    # Control-plane capability a Hushh-operated agent runtime (pod) uses to fetch
    # its own system prompt at runtime (prompt-sync). INTERNAL ONLY: never
    # external-requestable and never a data authority, so it can never read PKM or
    # a user's data. Listed in INTERNAL_ONLY_SCOPE_VALUES below.
    CAP_AGENT_PROMPT_SYNC = "cap.agent.prompt.sync"

    @classmethod
    def list(cls):
        """List all static scopes."""
        return [scope.value for scope in cls]

    @classmethod
    def is_dynamic_scope(cls, scope: str) -> bool:
        """
        Check if a scope is a dynamic attr.* scope.

        Dynamic scopes follow the pattern: attr.{domain}.{attribute}
        They are NOT defined in this enum but validated via DynamicScopeGenerator.
        """
        return bool(_DYNAMIC_SCOPE_PATTERN.fullmatch(str(scope or "").strip()))

    @classmethod
    def is_external_requestable_scope(cls, scope: str) -> bool:
        """Return whether an external app may request ``scope``.

        External information authority is always a discovered semantic branch
        (``attr.<domain>.<scope>.*``). Exact manifest paths, broad PKM
        authorities, and vault authority are internal projection details.
        """
        normalized = str(scope or "").strip()
        if normalized == cls.CAP_ONE_INVOKE.value:
            return True
        if not _EXTERNAL_DYNAMIC_SCOPE_PATTERN.fullmatch(normalized):
            return False
        from hushh_mcp.consent.pkm_scope_policy import is_private_pkm_export_scope

        return not is_private_pkm_export_scope(normalized)

    @classmethod
    def is_retired_scope(cls, scope: str) -> bool:
        """Return whether ``scope`` is a historical, non-authorizing value."""
        normalized = str(scope or "").strip()
        if normalized in RETIRED_SCOPE_VALUES:
            return True
        from hushh_mcp.consent.pkm_scope_policy import is_source_library_pkm_scope

        return is_source_library_pkm_scope(normalized)

    @classmethod
    def is_wildcard_scope(cls, scope: str) -> bool:
        """Check if a scope is a wildcard pattern (ends with .*)."""
        return scope.endswith(".*")

    @classmethod
    def validate(cls, scope: str, user_id: Optional[str] = None) -> bool:
        """
        Validate a scope - static or dynamic.

        Args:
            scope: The scope string to validate
            user_id: Optional user ID for dynamic scope validation

        Returns:
            True if the scope is valid
        """
        if cls.is_retired_scope(scope):
            return False

        # Exact registered owner-item scopes are structurally valid tokens,
        # though they remain non-discoverable and non-requestable externally.
        # Their issuance and reads separately require owner-started DB lineage.
        # The ordinary private-path guard below must not retire these records.
        from hushh_mcp.consent.pkm_scope_policy import is_owner_item_grant_scope

        if scope.startswith("attr.secrets.items.") and is_owner_item_grant_scope(scope):
            return True

        # Check static scopes first
        if scope in ACTIVE_RESERVED_SCOPE_VALUES:
            return True

        # Check dynamic scopes
        if cls.is_dynamic_scope(scope):
            # Dynamic paths may carry the two PKM collection markers, but only
            # at their authored manifest positions. Keep token validation in
            # lockstep with discovery so malformed structural paths cannot be
            # issued even when they arrive through an old pending request.
            from hushh_mcp.consent.internal_path_keys import is_internal_manifest_path

            dynamic_path = str(scope).split(".", 2)[-1].removesuffix(".*")
            if is_internal_manifest_path(dynamic_path):
                return False
            # Import here to avoid circular dependency
            from hushh_mcp.consent.scope_generator import get_scope_generator

            generator = get_scope_generator()

            # Parse and validate format
            domain, attr_key, is_wildcard = generator.parse_scope(scope)
            if domain is None:
                return False

            # If user_id provided, validate against stored attributes
            if user_id:
                import asyncio

                try:
                    loop = asyncio.get_event_loop()
                    return loop.run_until_complete(generator.validate_scope(scope, user_id))
                except RuntimeError:
                    # No event loop, just validate format
                    return True

            return True

        return False

    @classmethod
    def check_access(
        cls,
        requested_scope: str,
        granted_scopes: Sequence[str],
    ) -> bool:
        """
        Check if a requested scope is covered by granted scopes.

        Handles:
        - Direct matches
        - Wildcard matches (attr.financial.* covers attr.financial.holdings)
        - VAULT_OWNER grants all access

        Args:
            requested_scope: The scope being requested
            granted_scopes: List of scopes that have been granted

        Returns:
            True if access should be granted
        """
        # VAULT_OWNER grants everything
        if cls.VAULT_OWNER.value in granted_scopes:
            return True

        granted_scopes = [scope for scope in granted_scopes if not cls.is_retired_scope(scope)]

        # Direct match
        if requested_scope in granted_scopes:
            return True

        # Check wildcard matches for dynamic scopes
        if cls.is_dynamic_scope(requested_scope):
            from hushh_mcp.consent.scope_generator import get_scope_generator

            generator = get_scope_generator()

            for granted in granted_scopes:
                if generator.matches_wildcard(requested_scope, granted):
                    return True

        return False

    @classmethod
    def operation_scopes(cls):
        """Return all operation scopes (non-attribute)."""
        return [
            cls.PORTFOLIO_IMPORT,
            cls.BROKERAGE_TRANSFER_WRITE,
            cls.PKM_READ,
            cls.PKM_WRITE,
        ]

    @classmethod
    def agent_scopes(cls):
        """Return all agent operation scopes."""
        return [
            cls.AGENT_KAI_ANALYZE,
            cls.AGENT_WALLET_MANAGE,
            cls.AGENT_NAV_REVIEW,
            cls.AGENT_KYC_PROCESS,
            cls.AGENT_KYC_REDRAFT_LLM,
        ]

    @classmethod
    def capability_scopes(cls):
        """Return workflow capability scopes that are not durable attr.* PKM scopes."""
        return [
            cls.CAP_ONE_INVOKE,
            cls.CAP_LOCATION_LIVE_SHARE,
            cls.CAP_LOCATION_LIVE_VIEW,
            cls.CAP_LOCATION_COMMAND_READ,
            cls.CAP_LOCATION_LIVE_REQUEST,
            cls.CAP_LOCATION_LIVE_REVOKE,
            cls.CAP_LOCATION_LIVE_REFER_REQUEST,
            cls.CAP_LOCATION_NEARBY_PUBLISH,
            cls.CAP_LOCATION_NEARBY_DISCOVER,
            cls.CAP_LOCATION_NEARBY_REVOKE,
            cls.CAP_LOCATION_PLACE_RATING_PUBLISH,
            cls.CAP_LOCATION_PLACE_RATING_DISCOVER,
            cls.CAP_LOCATION_PLACE_RATING_REVOKE,
            cls.CAP_PKM_MARKETPLACE_VIEW,
            cls.CAP_PKM_MARKETPLACE_MANAGE,
            cls.CAP_EMAIL_INBOX_VIEW,
            cls.CAP_CALENDAR_EVENTS_VIEW,
            cls.CAP_FINANCE_CONNECTIONS_VIEW,
            cls.CAP_PUPPY_INFERENCE,
            cls.CAP_MEMORY_PROVIDER_PROCESS,
        ]

    @classmethod
    def external_scopes(cls):
        """Return reserved scopes that may be requested by external apps.

        Dynamic ``attr.*`` authorities are discovered per user and therefore
        cannot be enumerated here.
        """
        return [cls.CAP_ONE_INVOKE]


# ==================== Scope Policy v2 ====================

SCOPE_POLICY_VERSION = 2

# Slugs are deterministic, lowercase, path-safe identifiers. Compatibility
# parsing still accepts domain-level and exact attr paths internally; the
# external request surface is deliberately narrower and accepts one semantic
# branch wildcard only.
_SCOPE_SLUG = r"[a-z](?:[a-z0-9_]{0,62}[a-z0-9])?"
# PKM manifests use these two explicit collection markers in otherwise
# requestable leaf paths. They are not general-purpose leading-underscore
# identifiers: internal-path policy still validates their placement before a
# scope can enter the discoverable catalog.
_SCOPE_PATH_SEGMENT = rf"(?:{_SCOPE_SLUG}|_(?:entities|items))"
_DYNAMIC_SCOPE_PATTERN = re.compile(
    rf"attr\.{_SCOPE_SLUG}\.(?:\*|{_SCOPE_PATH_SEGMENT}(?:\.{_SCOPE_PATH_SEGMENT})*(?:\.\*)?)"
)
_EXTERNAL_DYNAMIC_SCOPE_PATTERN = re.compile(rf"attr\.{_SCOPE_SLUG}\.{_SCOPE_SLUG}\.\*")

ACTIVE_RESERVED_SCOPE_VALUES: frozenset[str] = frozenset(scope.value for scope in ConsentScope)
INTERNAL_ONLY_SCOPE_VALUES: frozenset[str] = frozenset(
    {
        ConsentScope.VAULT_OWNER.value,
        ConsentScope.PKM_READ.value,
        ConsentScope.PKM_WRITE.value,
        ConsentScope.CAP_AGENT_PROMPT_SYNC.value,
    }
)
EXTERNAL_REQUESTABLE_RESERVED_SCOPE_VALUES: frozenset[str] = frozenset(
    {ConsentScope.CAP_ONE_INVOKE.value}
)

# These values remain valid historical audit text only. They are deliberately
# absent from ConsentScope so no active enforcement path can authorize them.
RETIRED_SCOPE_VALUES: frozenset[str] = frozenset(
    {
        "agent.one.orchestrate",
        "portfolio.analyze",
        "portfolio.read",
        "chat.history.read",
        "chat.history.write",
        "embedding.profile.read",
        "embedding.profile.compute",
        "pkm.metadata",
        "agent.kai.debate",
        "agent.kai.infer",
        "agent.kai.chat",
        "agent.kai.execute",
        "agent.nav.revoke",
        "agent.kyc.draft",
        "agent.kyc.writeback",
        "cap.pkm.marketplace.publish",
        "external.sec.filings",
        "external.news.api",
        "external.market.data",
        "external.renaissance.data",
    }
)


# ==================== Token & Link Prefixes ====================

CONSENT_TOKEN_PREFIX = "HCT"  # noqa: S105 - Hushh Consent Token
TRUST_LINK_PREFIX = "HTL"  # noqa: S105 - Hushh Trust Link
AGENT_ID_PREFIX = "agent_"
USER_ID_PREFIX = "user_"

# ==================== Defaults (used if .env fails to load) ====================

# These are fallbacks — real defaults should come from config.py which loads from .env
DEFAULT_CONSENT_TOKEN_EXPIRY_MS = 1000 * 60 * 60 * 24 * 7  # 7 days
DEFAULT_TRUST_LINK_EXPIRY_MS = 1000 * 60 * 60 * 24 * 30  # 30 days

# ==================== Gemini Model Configuration ====================

# Standard model for agent work across the codebase (One specialists, Kai
# debate agents, HushhAgent manifest default, portfolio import). Keep every
# agent lane on the same generation; the voice head uses the dedicated Live
# model via AGENT_ONE_ADK_MODEL instead.
#
# One switch: HUSSH_GEMINI_TEXT_MODEL moves every text agent to a new generation
# at once (manifests say `gemini-default` and resolve here). The default is the
# configured release target; each lane proves model availability under its own
# runtime identity before traffic promotion. Its Vertex allowed-models policy
# must admit the configured id. Founder rule 2026-09-14: the Gemini catalog
# (runtime_providers/model_catalog.py and registry.py) lists only the last two
# releases at all times; a roll-forward replaces the oldest, never adds a third.
# Every text manifest, the memory chain included, names `gemini-default`; only
# the Live head pins a model directly, and that pin stays explicit in its manifest.
# Owner decision 2026-11-14: roll managed text fleet default to Gemini 4 Hydrogen on global.
FLEET_TEXT_MODEL_DEFAULT = "gemini-4-hydrogen"


def fleet_text_model_from_env(overrides: "Mapping[str, str] | None" = None) -> str:
    """The switched fleet text model: HUSSH_GEMINI_TEXT_MODEL, else the proven default."""
    if overrides is not None:
        return (overrides.get("HUSSH_GEMINI_TEXT_MODEL") or "").strip() or FLEET_TEXT_MODEL_DEFAULT
    from hushh_mcp.runtime_settings import managed_ai_settings

    return managed_ai_settings().text_model


GEMINI_MODEL = fleet_text_model_from_env()


# ==================== Kai Portfolio Import Defaults ====================

# Portfolio import extraction is prompt-first and optimized for lower latency. The
# model itself is the fleet model; only these sampling settings are import-specific.
KAI_PORTFOLIO_IMPORT_ENABLE_THINKING = True
KAI_PORTFOLIO_IMPORT_THINKING_LEVEL = "LOW"
KAI_PORTFOLIO_IMPORT_MAX_OUTPUT_TOKENS = 32768

# ==================== Kai LLM Deterministic Runtime ====================

# Keep Kai decision-bearing generation deterministic to reduce user confusion.
KAI_LLM_TEMPERATURE = 0.0
# Default output budget for Kai text-generation helpers.
KAI_LLM_MAX_OUTPUT_TOKENS_DEFAULT = 16384
# Larger output budget for long-form generation paths.
KAI_LLM_MAX_OUTPUT_TOKENS_LARGE = 32768
# Optimize stream output budget.
KAI_OPTIMIZE_MAX_OUTPUT_TOKENS = 16384
# Debate synthesis output budget.
KAI_SYNTHESIS_MAX_OUTPUT_TOKENS = 2048
# Keep reasoning mode enabled for optimize/debate quality.
KAI_LLM_THINKING_ENABLED = True
# Keep Kai LLM operons aligned with manifest thinking_level=low for fast responses.
KAI_LLM_THINKING_LEVEL = "LOW"
# Stream thought chunks for telemetry/progress surfaces.
KAI_LLM_STREAM_INCLUDE_THOUGHTS = True
# Optimize stream hard timeout (seconds).
KAI_OPTIMIZE_STREAM_TIMEOUT_SECONDS = 240

# ==================== Exports ====================

__all__ = [
    "ConsentScope",
    "CONSENT_TOKEN_PREFIX",
    "TRUST_LINK_PREFIX",
    "AGENT_ID_PREFIX",
    "USER_ID_PREFIX",
    "DEFAULT_CONSENT_TOKEN_EXPIRY_MS",
    "DEFAULT_TRUST_LINK_EXPIRY_MS",
    "GEMINI_MODEL",
    "KAI_PORTFOLIO_IMPORT_ENABLE_THINKING",
    "KAI_PORTFOLIO_IMPORT_THINKING_LEVEL",
    "KAI_PORTFOLIO_IMPORT_MAX_OUTPUT_TOKENS",
    "KAI_LLM_TEMPERATURE",
    "KAI_LLM_MAX_OUTPUT_TOKENS_DEFAULT",
    "KAI_LLM_MAX_OUTPUT_TOKENS_LARGE",
    "KAI_OPTIMIZE_MAX_OUTPUT_TOKENS",
    "KAI_SYNTHESIS_MAX_OUTPUT_TOKENS",
    "KAI_LLM_THINKING_ENABLED",
    "KAI_LLM_THINKING_LEVEL",
    "KAI_LLM_STREAM_INCLUDE_THOUGHTS",
    "KAI_OPTIMIZE_STREAM_TIMEOUT_SECONDS",
]
