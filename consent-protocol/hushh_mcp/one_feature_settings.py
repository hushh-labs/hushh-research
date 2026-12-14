"""One feature rollout readers; runtime_settings keeps compatibility exports."""


def one_feed_attention_uat_admitted() -> bool:
    """A positive, unambiguous UAT deployment lane is mandatory.

    Runtime ENVIRONMENT=uat is insufficient: Dev deliberately uses that runtime
    name. The mutable database switch supplies the independent opt-in and instant
    rollback; missing state fails closed in the owning Feed reader.
    """
    import os

    lanes = {
        value.strip().lower()
        for key in ("HUSHH_DEPLOY_ENV", "DEPLOY_ENV", "_DEPLOY_ENV")
        if (value := os.getenv(key, "")).strip()
    }
    environments = {os.getenv(key, "").strip().lower() for key in ("ENVIRONMENT", "APP_ENV")}
    return lanes == {"uat"} and not environments.intersection({"prod", "production"})


def one_business_directory_enabled() -> bool:
    """Real read-only suggestions have an independent default-off rollout gate."""
    from hushh_mcp.runtime_settings import _clean_env

    return _clean_env("ONE_BUSINESS_DIRECTORY_ENABLED").lower() == "true"


def one_profile_research_enabled() -> bool:
    """Default-off rollout for One's reviewed public-profile card."""
    from hushh_mcp.runtime_settings import _clean_env

    return _clean_env("ONE_PROFILE_RESEARCH_ENABLED").lower() == "true"


def one_todo_suggestions_enabled() -> bool:
    """Explicit rollout for owner-approved task summary processing."""
    from hushh_mcp.runtime_settings import _clean_env

    return _clean_env("ONE_TODO_SUGGESTIONS_ENABLED").lower() == "true"


def one_private_meeting_files_enabled() -> bool:
    """Explicit rollout for a private agent reading its owner's meeting files and notes.

    Off unless set, because it lets a private agent send meeting file states, links and (for the
    original notes) note text to the owner's own signed-in session. See the Calendar private
    meeting-file security review before turning it on.
    """
    from hushh_mcp.runtime_settings import _clean_env

    return _clean_env("ONE_PRIVATE_MEETING_FILES_ENABLED").lower() == "true"


def one_finance_chat_semantic_brain_enabled() -> bool:
    """Runtime capability switch for #10829 Finance x One Chat semantic brain.

    Default ON in Dev and UAT (`dev` / `development` / `uat`), default OFF in
    Production and test/unspecified environments unless explicitly toggled via
    `ONE_FINANCE_CHAT_SEMANTIC_BRAIN` (or `BACKEND_RUNTIME_CONFIG_JSON`).
    Explicit falsy values disable it instantaneously across every environment.
    """
    from hushh_mcp.runtime_settings import _clean_env

    explicit = _clean_env("ONE_FINANCE_CHAT_SEMANTIC_BRAIN").lower()
    if explicit in {"1", "true", "yes", "on", "enabled"}:
        return True
    if explicit in {"0", "false", "no", "off", "disabled"}:
        return False
    env = (_clean_env("HUSHH_DEPLOY_ENV") or _clean_env("ENVIRONMENT")).lower()
    return env in {"dev", "development", "uat"}


def one_finance_cross_agent_flywheel_enabled(user_id: str = "") -> bool:
    """Fail-closed Phase 4 cross-agent weekly money flywheel admission reader."""
    from hushh_mcp.services.connector_feature_admission import connector_feature_enabled

    return bool(connector_feature_enabled("one_finance_cross_agent_flywheel", user_id))
