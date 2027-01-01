from __future__ import annotations

import json
import logging
import os
from dataclasses import dataclass, field
from functools import lru_cache
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from dotenv import load_dotenv

from hushh_mcp import one_feature_settings, runtime_environment, runtime_setting_records

load_dotenv(Path(__file__).resolve().parents[1] / ".env", override=False)
# Local-only maintainer overlay. Developers keep the reviewer fixture
# (REVIEWER_UID / REVIEWER_VAULT_PASSPHRASE, hydrated from Secret Manager by
# bootstrap) and local toggles like APP_REVIEW_MODE in .env.local so agents can
# review app changes on localhost. This file is absent in deployed environments,
# so this is a no-op there; override=False keeps the canonical .env authoritative
# for any shared key.
load_dotenv(Path(__file__).resolve().parents[1] / ".env.local", override=False)

APP_SIGNING_KEY_ENV = "APP_SIGNING_KEY"
VAULT_DATA_KEY_ENV = "VAULT_DATA_KEY"
# KMS envelope resolution (SC-12/SC-28): the DEKs above may instead be supplied as
# KMS-wrapped ciphertext + a KEK resource, unwrapped once at startup. Off by default.
APP_SIGNING_KEY_CIPHERTEXT_ENV = "APP_SIGNING_KEY_CIPHERTEXT"
VAULT_DATA_KEY_CIPHERTEXT_ENV = "VAULT_DATA_KEY_CIPHERTEXT"
KMS_KEK_RESOURCE_ENV = "KMS_KEK_RESOURCE"
# Connector-credential encryption password (PBKDF2 input) for the MuleSoft
# PBKDF2-AES256-CBC scheme. Separate trust domain from VAULT_DATA_KEY (user
# data). Falls back to VAULT_DATA_KEY until a dedicated key is provisioned.
CONNECTOR_SECRETS_KEY_ENV = "CONNECTOR_SECRETS_KEY"  # noqa: S105
# Constant KDF parameters for the MuleSoft PBKDF2-AES256-CBC connector scheme.
# These are identical across every MuleSoft-published CRM, so they live in config
# rather than being repeated on each registry row. A row MAY still override them
# (kdf_salt / kdf_iterations columns); config is the default when the row omits.
# The salt is not a secret; the derived key never leaves connector-key custody.
CONNECTOR_KDF_SALT_ENV = "CONNECTOR_KDF_SALT"
CONNECTOR_KDF_ITERATIONS_ENV = "CONNECTOR_KDF_ITERATIONS"
# Native FIPS default for MuleSoft JCE PBKDF2withHmacSHA256; overridable via env.
_CONNECTOR_KDF_ITERATIONS_DEFAULT = 65536
OMNIGATEWAY_CLIENT_ID_ENV = "OMNIGATEWAY_CLIENT_ID"
OMNIGATEWAY_CLIENT_SECRET_ENV = "OMNIGATEWAY_CLIENT_SECRET"  # noqa: S105
OMNIGATEWAY_EXT_CRM_CLIENT_ID_ENV = "OMNIGATEWAY_EXT_CRM_CLIENT_ID"
OMNIGATEWAY_EXT_CRM_CLIENT_SECRET_ENV = "OMNIGATEWAY_EXT_CRM_CLIENT_SECRET"  # noqa: S105
APP_FRONTEND_ORIGIN_ENV = "APP_FRONTEND_ORIGIN"
FIREBASE_ADMIN_CREDENTIALS_JSON_ENV = "FIREBASE_ADMIN_CREDENTIALS_JSON"
FIREBASE_SERVICE_ACCOUNT_JSON_ENV = "FIREBASE_SERVICE_ACCOUNT_JSON"
FIREBASE_AUTH_PROJECT_ID_ENV = "FIREBASE_AUTH_PROJECT_ID"
GMAIL_OAUTH_TOKEN_KEY_ENV = "GMAIL_OAUTH_TOKEN_KEY"  # noqa: S105
# Server-held Plaid custody is retired. These two keys exist solely so
# scripts/ops/plaid_server_custody_retire.py can decrypt the remaining stored
# tokens and disconnect them at Plaid. Remove both once that script has run in
# every environment and migration 239 has dropped the tables.
PLAID_ACCESS_TOKEN_KEY_ENV = "PLAID_ACCESS_TOKEN_KEY"  # noqa: S105
FUNDING_SECRET_ENCRYPTION_KEY_ENV = "FUNDING_SECRET_ENCRYPTION_KEY"  # noqa: S105
# Apple Wallet pass signing material. The three PEMs arrive as their own Cloud
# Run secret refs (never inside BACKEND_RUNTIME_CONFIG_JSON) and are read here so
# that no service reads them from the environment directly.
WALLET_PASS_CERT_PEM_ENV = "WALLET_PASS_CERT_PEM"  # noqa: S105
WALLET_PASS_KEY_PEM_ENV = "WALLET_PASS_KEY_PEM"  # noqa: S105
WALLET_PASS_WWDR_PEM_ENV = "WALLET_PASS_WWDR_PEM"  # noqa: S105
WALLET_PASS_TEAM_IDENTIFIER_ENV = "WALLET_PASS_TEAM_IDENTIFIER"  # noqa: S105
WALLET_PASS_TYPE_IDENTIFIER_ENV = "WALLET_PASS_TYPE_IDENTIFIER"  # noqa: S105
_WALLET_PASS_TYPE_IDENTIFIER_DEFAULT = "pass.com.hushh.app.one"  # noqa: S105
# Signing provider. ``local`` signs in-process with the PEMs above;
# ``service`` delegates to the org-owned hushh-wallet-api, which holds its own
# certificate. Defaults to ``local`` so an unconfigured deployment keeps the
# behaviour it already had.
WALLET_PASS_PROVIDER_ENV = "WALLET_PASS_PROVIDER"  # noqa: S105
WALLET_API_BASE_URL_ENV = "WALLET_API_BASE_URL"  # noqa: S105
WALLET_API_KEY_ENV = "WALLET_API_KEY"  # noqa: S105
_WALLET_API_BASE_URL_DEFAULT = "https://hushh-wallet-api-fro3hygenq-uc.a.run.app"

BACKEND_RUNTIME_CONFIG_JSON_ENV = "BACKEND_RUNTIME_CONFIG_JSON"

_BACKEND_RUNTIME_ENV_MAP: dict[str, str] = {
    **runtime_environment.SCOPE_COMMERCE_ENV_MAP,
    "firebase_auth_project_id": FIREBASE_AUTH_PROJECT_ID_ENV,
    "auth_db_listener_isolation_enabled": "AUTH_DB_LISTENER_ISOLATION_ENABLED",
    "pod_dev_inference_bridge_json": "HUSSH_POD_DEV_INFERENCE_BRIDGE_JSON",
    "hussh_shared_files_enabled": "HUSSH_SHARED_FILES_ENABLED",
    "hussh_shared_files_bucket": "HUSSH_SHARED_FILES_BUCKET",
    "protected_document_delivery": "PROTECTED_DOCUMENT_DELIVERY_ENABLED",
    "document_delivery_bucket": "DOCUMENT_DELIVERY_BUCKET",
    "document_delivery_bucket_identity": "DOCUMENT_DELIVERY_BUCKET_IDENTITY",
    "one_plg_export_enabled": "ONE_PLG_EXPORT_ENABLED",
    "one_plg_activity_enabled": "ONE_PLG_ACTIVITY_ENABLED",
    "one_metrics_feature_observations_binding_json": "ONE_METRICS_FEATURE_OBSERVATIONS_BINDING_JSON",
    "one_metrics_uat_feature_observations_binding_json": "ONE_METRICS_UAT_FEATURE_OBSERVATIONS_BINDING_JSON",
    "one_plg_activity_all_registered": "ONE_PLG_ACTIVITY_ALL_REGISTERED",
    "one_plg_audience_enabled": "ONE_PLG_AUDIENCE_ENABLED",
    "one_plg_subscription_enabled": "ONE_PLG_SUBSCRIPTION_ENABLED",
    "one_plg_dev_export_enabled": "ONE_PLG_DEV_EXPORT_ENABLED",
    "one_plg_activity_dev_enabled": "ONE_PLG_ACTIVITY_DEV_ENABLED",
    "one_plg_uat_export_enabled": "ONE_PLG_UAT_EXPORT_ENABLED",
    "one_plg_activity_uat_enabled": "ONE_PLG_ACTIVITY_UAT_ENABLED",
    "one_plg_owner_export_enabled": "ONE_PLG_OWNER_EXPORT_ENABLED",
    "one_plg_attempt_email_enabled": "ONE_PLG_ATTEMPT_EMAIL_ENABLED",
    "email_auth_enabled": "EMAIL_AUTH_ENABLED",
    "email_auth_risk_manifest": "EMAIL_AUTH_RISK_MANIFEST",
    "email_auth_mail_api_endpoint": "EMAIL_AUTH_MAIL_API_ENDPOINT",
    "email_auth_mail_from": "EMAIL_AUTH_MAIL_FROM",
    "wallet_artwork_providers_enabled": "HUSHH_WALLET_ARTWORK_PROVIDERS_ENABLED",
    "wallet_artwork_providers_path": "HUSHH_WALLET_ARTWORK_PROVIDERS_PATH",
    "wallet_artwork_catalog_path": "HUSHH_WALLET_ARTWORK_CATALOG_PATH",
    "pkm_answer_requests_enabled": "PKM_ANSWER_REQUESTS_ENABLED",
    "pkm_answer_payments_enabled": "PKM_ANSWER_PAYMENTS_ENABLED",
    "pkm_answer_composer_enabled": "PKM_ANSWER_COMPOSER_ENABLED",
    "pkm_answer_stripe_mode": "PKM_ANSWER_STRIPE_MODE",
    "answer_work_drain_enabled": "ANSWER_WORK_DRAIN_ENABLED",
    "answer_work_drain_audience": "ANSWER_WORK_DRAIN_AUDIENCE",
    "environment": "ENVIRONMENT",
    "gcp_project_id": "GCP_PROJECT_ID",
    "dev_target": "DEV_TARGET",
    "hosted_custody_profile": "HUSHH_HOSTED_CUSTODY_PROFILE",
    "db_user": "DB_USER",
    "hushh_genai_auth_mode": "HUSHH_GENAI_AUTH_MODE",
    "google_genai_use_vertexai": "GOOGLE_GENAI_USE_VERTEXAI",
    "google_cloud_project": "GOOGLE_CLOUD_PROJECT",
    "google_cloud_location": "GOOGLE_CLOUD_LOCATION",
    "hushh_vertex_locations": "HUSHH_VERTEX_LOCATIONS",
    "db_host": "DB_HOST",
    "db_port": "DB_PORT",
    "db_name": "DB_NAME",
    "db_unix_socket": "DB_UNIX_SOCKET",
    "cloudsql_instance_connection_name": "CLOUDSQL_INSTANCE_CONNECTION_NAME",
    "cloudsql_proxy_port": "CLOUDSQL_PROXY_PORT",
    "consent_sse_enabled": "CONSENT_SSE_ENABLED",
    "sync_remote_enabled": "SYNC_REMOTE_ENABLED",
    "referral_scoring_drain_enabled": "REFERRAL_SCORING_DRAIN_ENABLED",
    "referral_scoring_drain_scheduler_audience": "REFERRAL_SCORING_DRAIN_SCHEDULER_AUDIENCE",
    "referral_scoring_drain_scheduler_project_id": "REFERRAL_SCORING_DRAIN_SCHEDULER_PROJECT_ID",
    "referral_scoring_drain_scheduler_service_account_email": "REFERRAL_SCORING_DRAIN_SCHEDULER_SERVICE_ACCOUNT_EMAIL",
    "developer_api_enabled": "DEVELOPER_API_ENABLED",
    "remote_mcp_enabled": "REMOTE_MCP_ENABLED",
    "cors_allowed_origins": "CORS_ALLOWED_ORIGINS",
    "obs_data_stale_ratio_threshold": "OBS_DATA_STALE_RATIO_THRESHOLD",
    "passkey_allowed_rp_ids": "PASSKEY_ALLOWED_RP_IDS",
    "plaid_env": "PLAID_ENV",
    "plaid_client_name": "PLAID_CLIENT_NAME",
    "plaid_country_codes": "PLAID_COUNTRY_CODES",
    "plaid_webhook_url": "PLAID_WEBHOOK_URL",
    "plaid_redirect_path": "PLAID_REDIRECT_PATH",
    "plaid_redirect_uri": "PLAID_REDIRECT_URI",
    "plaid_tx_history_days": "PLAID_TX_HISTORY_DAYS",
    "one_location_read_only_state_enabled": "ONE_LOCATION_READ_ONLY_STATE_ENABLED",
    "connections_panel_v2": "CONNECTIONS_PANEL_V2",
    "google_drive_connection": "GOOGLE_DRIVE_CONNECTION",
    "google_drive_live": "GOOGLE_DRIVE_LIVE",
    "google_drive_picker": "GOOGLE_DRIVE_PICKER",
    "drive_document_indexing": "DRIVE_DOCUMENT_INDEXING",
    "drive_four_group_index": "DRIVE_FOUR_GROUP_INDEX_ENABLED",
    "drive_document_sharing": "DRIVE_DOCUMENT_SHARING",
    "drive_agent_packages_enabled": "DRIVE_AGENT_PACKAGES_ENABLED",
    "drive_period_packets": "DRIVE_PERIOD_PACKETS_ENABLED",
    "gmail_chat_reads": "GMAIL_CHAT_READS",
    "google_drive_chat_reads": "GOOGLE_DRIVE_CHAT_READS",
    "curated_mcp_connectors": "CURATED_MCP_CONNECTORS",
    "one_finance_cross_agent_flywheel": "ONE_FINANCE_CROSS_AGENT_FLYWHEEL",
    "connector_internal_owner_cohort": "CONNECTOR_INTERNAL_OWNER_COHORT",
    "connector_uat_all_users": "CONNECTOR_UAT_ALL_USERS",
    "connector_production_owner_cohort": "CONNECTOR_PRODUCTION_OWNER_COHORT",
    "connector_production_all_users": "CONNECTOR_PRODUCTION_ALL_USERS",
    # Nearby check-in admission. Both are required to open the flow in
    # production -- the mode alone leaves it closed -- so that a half-finished
    # rollout fails safe. See `_nearby_presence_enabled` in the location routes.
    "one_location_nearby_presence_mode": "ONE_LOCATION_NEARBY_PRESENCE_MODE",
    "one_location_nearby_presence_cohort": "ONE_LOCATION_NEARBY_PRESENCE_COHORT",
    "consent_center_summary_v2_enabled": "CONSENT_CENTER_SUMMARY_V2_ENABLED",
    "db_bulk_batching_enabled": "DB_BULK_BATCHING_ENABLED",
    "hushh_trusted_device_enabled": "HUSSH_TRUSTED_DEVICE_ENABLED",
    "hushh_trusted_device_uat_allowlist": "HUSSH_TRUSTED_DEVICE_UAT_ALLOWLIST",
    # UAT-only Hushh Tech client. Non-secret policy lives in the structured
    # config; the launch-code pepper remains a direct Secret Manager binding.
    "hushh_tech_client_enabled": "HUSSH_TECH_CLIENT_ENABLED",
    "hushh_tech_developer_app_id": "HUSSH_TECH_DEVELOPER_APP_ID",
    "hushh_tech_allowed_audience": "HUSSH_TECH_ALLOWED_AUDIENCE",
    "hushh_tech_allowed_redirect_uris": "HUSSH_TECH_ALLOWED_REDIRECT_URIS",
    "hushh_tech_allowed_consent_scopes": "HUSSH_TECH_ALLOWED_CONSENT_SCOPES",
    "hushh_tech_uat_firebase_uid_allowlist": "HUSSH_TECH_UAT_FIREBASE_UID_ALLOWLIST",
    "hushh_tech_shadow_max_age_ms": "HUSSH_TECH_SHADOW_MAX_AGE_MS",
    "hushh_tech_trusted_proxy_hops": "HUSSH_TECH_TRUSTED_PROXY_HOPS",
    "hushh_tech_proxy_audience": "HUSSH_TECH_PROXY_AUDIENCE",
    "hushh_tech_trusted_proxy_service_accounts": ("HUSSH_TECH_TRUSTED_PROXY_SERVICE_ACCOUNTS"),
    "one_wallet_card_enabled": "ONE_WALLET_CARD_ENABLED",
    "one_mail_enabled": "ONE_MAIL_ENABLED",
    "one_calendar_enabled": "ONE_CALENDAR_ENABLED",
    "one_main_chat_location_enabled": "ONE_MAIN_CHAT_LOCATION_ENABLED",
    "workos_sso_enabled": "WORKOS_SSO_ENABLED",
    "desktop_sign_in_enabled": "DESKTOP_SIGN_IN_ENABLED",
    "one_career_enabled": "ONE_CAREER_ENABLED",
    "wallet_pass_team_identifier": "WALLET_PASS_TEAM_IDENTIFIER",
    "wallet_pass_type_identifier": "WALLET_PASS_TYPE_IDENTIFIER",
    # Advisor directory base URL. Not a secret, so it travels in this config
    # blob rather than as another line in the Cloud Build deploy step — that
    # step's inline script sits close to Cloud Build's 10,000-character arg
    # ceiling, and every line added there is borrowed against it. The bearer
    # key is a real secret and stays in --set-secrets.
    "advisors_api_base_url": "ADVISORS_API_BASE_URL",
    # Insurance agent directory base URL. Non-secret, same reasoning as
    # the advisor base URL directly above; the bearer key is a real
    # secret and is mounted through --set-secrets instead.
    "insurance_agents_api_base_url": "INSURANCE_AGENTS_API_BASE_URL",
    # NWS Nearby Intelligence base URL. Non-secret and the same reasoning again;
    # the X-NWS-API-Key is a real secret and is mounted through --set-secrets.
    # Unlike the two directories above, this service lives in hushh-tech-prod
    # rather than the lane project, so its key is mirrored across projects by
    # scripts/ops/sync_backend_runtime_secrets.py before the deploy runs.
    "nws_nearby_api_base_url": "NWS_NEARBY_API_BASE_URL",
    # NWS v4 net-worth contract. The base URL is the same service; the project
    # id is this lane's registered consumer identity upstream and must differ
    # between UAT and production, so it is derived from the deploy target rather
    # than carrying a default that one lane would inherit from another.
    "nws_nearby_v4_api_base_url": "NWS_NEARBY_V4_API_BASE_URL",
    "nws_nearby_v4_project_id": "NWS_NEARBY_V4_PROJECT_ID",
    # Places directory switch. Deliberately its own key rather than reusing the
    # nearby-presence mode: that flag governs co-presence, and closing
    # co-presence in production must not also close a business directory.
    "one_places_directory_enabled": "ONE_PLACES_DIRECTORY_ENABLED",
    "one_business_directory_enabled": "ONE_BUSINESS_DIRECTORY_ENABLED",
    "one_profile_research_enabled": "ONE_PROFILE_RESEARCH_ENABLED",
    "website_pwm_worker_audience": "WEBSITE_PWM_WORKER_AUDIENCE",
    "website_pwm_worker_identity": "WEBSITE_PWM_WORKER_IDENTITY",
    "website_pwm_grant_url": "WEBSITE_PWM_GRANT_URL",
    "one_todo_suggestions_enabled": "ONE_TODO_SUGGESTIONS_ENABLED",
    "one_magic_intelligence_phase": "ONE_MAGIC_INTELLIGENCE_PHASE",
    "one_magic_intelligence_inner_team_emails": "ONE_MAGIC_INTELLIGENCE_INNER_TEAM_EMAILS",
    "one_magic_intelligence_senior_team_emails": "ONE_MAGIC_INTELLIGENCE_SENIOR_TEAM_EMAILS",
    "one_magic_intelligence_qa_emails": "ONE_MAGIC_INTELLIGENCE_QA_EMAILS",
    # Withdraws One Live Voice mail reads and nothing else. Its own key rather
    # than GMAIL_CHAT_READS, which is owner-available by construction and so has
    # no runtime effect; making that one effective would close typed-chat mail
    # reads, mailbox-change proposals, the Workspace MCP Gmail lane and the
    # first-connect card, in production, with no value able to reopen them.
    # Absent leaves the code default (on), so it is a switch, not a rollout gate.
    "one_voice_mail_reads_enabled": "ONE_VOICE_MAIL_READS_ENABLED",
    # Speaking a mail digest aloud. Its own key and OFF by default: it is the
    # one path here that sends mail-derived text to a second model, so it is
    # enabled deliberately rather than inherited from the read switch.
    "one_voice_mail_narration_enabled": "ONE_VOICE_MAIL_NARRATION_ENABLED",
    # Connect Azure hub settings (public identifiers); absent, the routes refuse.
    "hussh_azure_app_client_id": "HUSSH_AZURE_APP_CLIENT_ID",
    "hussh_hosted_azure_client_id": "HUSSH_HOSTED_AZURE_CLIENT_ID",
    "hussh_azure_broker_sa": "HUSSH_AZURE_BROKER_SA",
    "hussh_azure_oauth_redirect_uri": "HUSSH_AZURE_OAUTH_REDIRECT_URI",
    "hussh_pod_image_reader_sa": "HUSSH_POD_IMAGE_READER_SA",
    "hussh_azure_pod_image_repository": "HUSSH_AZURE_POD_IMAGE_REPOSITORY",
    # Reply in an email's own Gmail thread. OFF by default like narration: it
    # is new capability whose recipient comes from a message, not a connection,
    # so each lane turns it on deliberately (deploy-uat passes it, production
    # passes false). It also gates the HTTP send of a reply card.
    "one_voice_mail_reply_enabled": "ONE_VOICE_MAIL_REPLY_ENABLED",
    # Scheduling an email for later, and listing/opening/sending Gmail drafts,
    # by voice. OFF by default like reply; each is also its own kill switch.
    "one_voice_mail_schedule_send_enabled": "ONE_VOICE_MAIL_SCHEDULE_SEND_ENABLED",
    "one_voice_mail_drafts_enabled": "ONE_VOICE_MAIL_DRAFTS_ENABLED",
    # The Cloud Scheduler drain that delivers scheduled mail. Its own key, so a
    # lane can pause delivery without withdrawing scheduling, and vice versa.
    "mail_scheduled_drain_enabled": "MAIL_SCHEDULED_DRAIN_ENABLED",
}


def _clean_env(name: str, default: str = "") -> str:
    return str(os.getenv(name, default) or "").strip()


def _bool_from_value(raw: Any, default: bool = False) -> bool:
    if raw is None:
        return default
    normalized = str(raw).strip().lower()
    if normalized in {"1", "true", "yes", "on", "enabled"}:
        return True
    if normalized in {"0", "false", "no", "off", "disabled"}:
        return False
    return default


def _int_from_value(raw: Any, default: int) -> int:
    try:
        return int(str(raw).strip())
    except (TypeError, ValueError):
        return default


def _csv_list(raw: Any) -> tuple[str, ...]:
    if raw is None:
        return tuple()
    if isinstance(raw, list):
        return tuple(str(item).strip() for item in raw if str(item).strip())
    return tuple(item.strip() for item in str(raw).split(",") if item.strip())


def _json_object_from_env(name: str) -> dict[str, Any]:
    raw = _clean_env(name)
    if not raw:
        return {}
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise RuntimeError(f"{name} must contain valid JSON") from exc
    if not isinstance(parsed, dict):
        raise RuntimeError(f"{name} must contain a JSON object")
    return parsed


def _normalize_origin(raw: str) -> str:
    value = str(raw or "").strip().rstrip("/")
    if not value:
        return ""
    parsed = urlparse(value)
    if parsed.scheme and parsed.netloc:
        return f"{parsed.scheme}://{parsed.netloc}"
    return value


def hydrate_runtime_environment() -> None:
    config = _json_object_from_env(BACKEND_RUNTIME_CONFIG_JSON_ENV)
    # The retained JSON keys are lane-specific. Only project the selected lane,
    # never let another lane's default false mask the intended activity gate.
    project = os.environ.get("GOOGLE_CLOUD_PROJECT", config.get("google_cloud_project"))
    activity_key = (
        {
            "hushh-pda-dev": "one_plg_dev_export_enabled",
            "hushh-pda-uat": "one_plg_uat_export_enabled",
        }.get(project)
        if isinstance(project, str)
        else None
    )
    for key, env_name in _BACKEND_RUNTIME_ENV_MAP.items():
        if key in {"one_plg_dev_export_enabled", "one_plg_uat_export_enabled"}:
            if key != activity_key or env_name in os.environ:
                continue
            env_name = "ONE_PLG_ACTIVITY_EXPORT_ENABLED"
        elif key == "one_metrics_uat_feature_observations_binding_json":
            if project != "hushh-pda-uat" or env_name in os.environ:
                continue
            env_name = "ONE_METRICS_FEATURE_OBSERVATIONS_BINDING_JSON"
        elif key == "one_metrics_feature_observations_binding_json" and project == "hushh-pda-uat":
            continue
        value = config.get(key)
        if value is None:
            continue
        rendered = runtime_environment.render_env_value(value)
        if rendered:
            os.environ.setdefault(env_name, rendered)


# Compatibility exports; the import-safe record definitions have no hydration side effects.
CoreSecuritySettings = runtime_setting_records.CoreSecuritySettings
FirebaseCredentialSettings = runtime_setting_records.FirebaseCredentialSettings
AppRuntimeSettings = runtime_setting_records.AppRuntimeSettings


@dataclass(frozen=True)
class WalletPassSettings:
    """Apple Wallet pass signing material and pass identifiers.

    Every PEM is ``repr=False`` so private key material can never surface in a
    log line, an exception repr or a traceback frame dump.
    """

    team_identifier: str
    pass_type_identifier: str
    cert_pem: str = field(repr=False, default="")
    key_pem: str = field(repr=False, default="")
    wwdr_pem: str = field(repr=False, default="")
    provider: str = "local"
    api_base_url: str = ""
    api_key: str = field(repr=False, default="")

    @property
    def uses_service_provider(self) -> bool:
        return self.provider == "service"

    @property
    def service_is_complete(self) -> bool:
        """The service provider needs a reachable base URL and a caller key."""
        return bool(self.api_base_url.strip() and self.api_key.strip())

    @property
    def is_complete(self) -> bool:
        """True only when every value needed to sign a pass is present."""
        return bool(
            self.team_identifier
            and self.pass_type_identifier
            and self.cert_pem
            and self.key_pem
            and self.wwdr_pem
        )


def get_optional_gmail_oauth_token_key() -> str:
    return _clean_env(GMAIL_OAUTH_TOKEN_KEY_ENV)


def get_optional_plaid_access_token_key() -> str:
    """Retirement-script only; see the note on PLAID_ACCESS_TOKEN_KEY_ENV."""
    return _clean_env(PLAID_ACCESS_TOKEN_KEY_ENV)


def get_optional_funding_secret_encryption_key() -> str:
    """Retirement-script only; see the note on PLAID_ACCESS_TOKEN_KEY_ENV."""
    return _clean_env(FUNDING_SECRET_ENCRYPTION_KEY_ENV)


def get_connector_secrets_key() -> str:
    """Password for connector-credential PBKDF2-AES256-CBC encryption.

    Separate trust domain from user-data encryption. Falls back to
    VAULT_DATA_KEY during transition so existing deployments keep working
    (rows encrypted under the fallback key must remain decryptable);
    provision a dedicated CONNECTOR_SECRETS_KEY before production self-serve.
    The fallback is logged once per process so operators can see the merged
    trust domain and schedule the key split + re-encryption.
    """
    dedicated = _clean_env(CONNECTOR_SECRETS_KEY_ENV)
    if dedicated:
        return dedicated
    _warn_key_fallback_once(
        "connector_secrets_key",
        "CONNECTOR_SECRETS_KEY not set; falling back to VAULT_DATA_KEY. "
        "Connector credentials and user-data encryption currently share one "
        "key domain. Provision CONNECTOR_SECRETS_KEY and re-encrypt registry "
        "rows to separate the trust domains.",
    )
    return _clean_env(VAULT_DATA_KEY_ENV)


_KEY_FALLBACK_WARNED: set[str] = set()


def _warn_key_fallback_once(key: str, message: str) -> None:
    """Log a key-domain fallback warning once per process per key."""
    if key in _KEY_FALLBACK_WARNED:
        return
    _KEY_FALLBACK_WARNED.add(key)
    import logging

    logging.getLogger(__name__).warning(message)


def get_connector_kdf_salt() -> str:
    """Constant PBKDF2 salt for MuleSoft connector creds, from config.

    Identical across every MuleSoft-published CRM, so it is config rather than a
    per-row column. Returns "" if unset (a row-level kdf_salt then takes over).
    The salt is not a secret.
    """
    return _clean_env(CONNECTOR_KDF_SALT_ENV)


def get_connector_kdf_iterations() -> int:
    """Constant PBKDF2 iteration count for MuleSoft connector creds, from config.

    Falls back to the MuleSoft JCE-native default when unset/invalid.
    """
    raw = _clean_env(CONNECTOR_KDF_ITERATIONS_ENV)
    try:
        value = int(raw)
        return value if value > 0 else _CONNECTOR_KDF_ITERATIONS_DEFAULT
    except (TypeError, ValueError):
        return _CONNECTOR_KDF_ITERATIONS_DEFAULT


def get_omnigateway_transport_headers(
    credential_profile: str = "shared",
) -> tuple[tuple[str, str], ...]:
    """Client-ID-Enforcement headers for the MuleSoft OmniGateway transport.

    These authenticate Hushh to the gateway. They are separate from the
    encrypted CRM credentials stored in enterprise_crm_registry and forwarded to
    MuleSoft for CRM-side auth.
    """
    if credential_profile == "external_crm":
        client_id_env = OMNIGATEWAY_EXT_CRM_CLIENT_ID_ENV
        client_secret_env = OMNIGATEWAY_EXT_CRM_CLIENT_SECRET_ENV
    elif credential_profile == "shared":
        client_id_env = OMNIGATEWAY_CLIENT_ID_ENV
        client_secret_env = OMNIGATEWAY_CLIENT_SECRET_ENV
    else:
        return ()
    client_id = _clean_env(client_id_env)
    client_secret = _clean_env(client_secret_env)
    headers: list[tuple[str, str]] = []
    if client_id:
        headers.append(("client_id", client_id))
    if client_secret:
        headers.append(("client_secret", client_secret))
    return tuple(headers)


def personal_agent_enabled() -> bool:
    """Kill-switch feature flag for the per-user personal-information agent.

    Master off-switch for the entire Phase 0 personal-agent surface (registry,
    HusshID minting, standing pkm.read issuance, pod keypair, prompt sync).
    Defaults OFF: nothing in that surface activates until this is explicitly
    turned on, and flipping it back to off disables the surface with no
    redeploy."""
    return _bool_from_value(_clean_env("PERSONAL_AGENT_ENABLED"), default=False)


def pod_directive_transport_enabled() -> bool:
    """Let the hub relay authorize and return an in-pod agent's directives.

    OFF by default. When off, the relay forwards the pod's text answer and
    ignores the ``directives`` the pod now always includes -- today's behaviour,
    exactly. When on, the relay supersedes the prior directive, re-validates each
    action against the gateway, issues a single-use ledger entry, and returns the
    resulting frames so the browser can render the card or launch the Debate.

    The switch is on the RELAY, not the pod, deliberately: the pod only ever
    PROPOSES intent (inert without an authorizer), and authorization is a hub
    responsibility because the ledger is DB-backed and the pod holds no database
    credential. Flipping this off is an instant, total rollback of app-driving
    from a pod turn."""
    return _bool_from_value(_clean_env("POD_DIRECTIVE_TRANSPORT_ENABLED"), default=False)


def pod_lifecycle_log_enabled() -> bool:
    """Append provisioning narrative to ``pod_lifecycle_events`` (migration 907).

    Defaults OFF because the table is a parked dev-only migration: with the flag
    up but the table absent every append would log a swallowed failure on every
    lifecycle transition, which is noise describing configuration rather than
    fault. The writer is fail-safe either way -- this flag only decides whether
    it tries. The READ side does not consult this flag at all -- by design, not
    omission: the endpoints treat an absent or empty table as an empty narrative
    and serve the snapshot from the registry row, so a half-enabled deployment
    degrades to snapshot-only with no second flag to keep in sync."""
    return _bool_from_value(_clean_env("POD_LIFECYCLE_LOG_ENABLED"), default=False)


def personal_agent_autoprovision_enabled() -> bool:
    """Allow automatic continuation for an already authorized BYOC home.

    OFF, phone verification reserves a ``pending`` registry row and HusshID;
    provisioning requires the owner-authorized route. ON, continuation still
    requires the recorded cloud to be authorized and ready. Unselected, Shared
    and managed placements retain their explicit owner selection/provision flow.

    Separate from ``PERSONAL_AGENT_ENABLED`` on purpose, and defaults OFF. The
    master flag opens the surface; this one decides whether verifying a phone
    *spends money*. A pod is a real billable host, and "every signup provisions"
    is exactly the shape that turns a load test into a bill -- so it must be a
    deliberate, separately-revocable act. ``PERSONAL_AGENT_MAX_PODS`` remains the
    ceiling underneath it, and is what actually bounds the spend.

    Intended for the dev environment while the flow is being proven end to end."""
    return _bool_from_value(_clean_env("PERSONAL_AGENT_AUTOPROVISION_ENABLED"), default=False)


def user_gcp_substrate_apply_enabled() -> bool:
    """Let the BYOC bootstrap CREATE resources in a user's own GCP project.

    OFF (the default) the ensurer still runs and still renders the full plan, but
    ``UserGcpBootstrap.apply`` stays in dry-run and nothing is created. That is the
    honest inert state: the plan and its resource identifiers are inspectable and
    diffable before anyone points them at a real person's cloud.

    Separate from ``HUSSH_USER_GCP_LIVE`` deliberately, because the two authorise
    different things. This one creates DURABLE infrastructure in someone else's project
    -- a KMS key, a CMEK bucket, a service account and its IAM -- which outlives any pod
    and which hushh cannot remove unilaterally. ``HUSSH_USER_GCP_LIVE`` merely creates a
    Cloud Run service on substrate that already exists. One switch for both would mean
    the first person to enable pod provisioning had silently also authorised permanent
    resource creation in their cloud.

    Consulted only when the person's ``deployment_target`` is the BYOC backend; every
    other target resolves to the no-substrate ensurer and never reaches this."""
    return _bool_from_value(_clean_env("HUSSH_USER_GCP_SUBSTRATE_APPLY"), default=False)


def personal_agent_backend() -> str:
    """Selected compute backend for the per-user agent (see ``compute_backend``).

    The provider abstraction's selector: which host stands a user's agent up.
    Empty/unset (the default) resolves to the inert ``NullBackend`` -- so even with
    the kill-switch on, nothing calls out to a real host until a backend is both
    explicitly named here. Supported deployment values are 'gcp' and 'user_gcp'."""
    return (_clean_env("PERSONAL_AGENT_BACKEND") or "").strip().lower()


# Dev-team-sized fleet ceiling. Deliberately small: every signed-in user gets a
# pod (founder decision), so the ceiling -- not an eligibility allowlist -- is the
# cost containment. See docs/product/principles/private-agent-requirements.md.
_PERSONAL_AGENT_MAX_PODS_DEFAULT = 50


def personal_agent_max_pods() -> int:
    """Hard ceiling on how many personal-agent pods may exist at once.

    A pod is a real, billable host once ``PERSONAL_AGENT_BACKEND`` names a live
    backend, and every signed-in user gets one, so a runaway test loop is a
    runaway bill. Provisioning checks this BEFORE asking a backend to stand a host
    up; at the ceiling the registry row is left untouched (``pending``) and a
    ``personal_agent_provisioning_capped`` feed row is written instead of raising,
    because provisioning is fire-and-forget and an exception there would be an
    invisible, unretried break.

    Defaults to 50. Unset, blank, non-numeric, and non-positive all FAIL SAFE back
    to that default rather than to "unlimited": a typo in the environment must
    never silently remove the ceiling. There is deliberately no unlimited value --
    to raise the ceiling, raise the number.

    THE NUMBER ABOVE THIS ONE, AND WHY IT IS A TRIGGER
    --------------------------------------------------
    This is a row count in our own registry. The platform number underneath it was
    read from the authority rather than from documentation:

        Cloud Run "Services", unit 1/{project}/{region}
        effectiveLimit = 1000, defaultLimit = 1000   (hushh-pda-dev, 2026-08-06)

    ``effectiveLimit == defaultLimit`` means no increase has ever been granted on
    that project. That is a **sharding trigger, not a wall**: the operator identity
    can measure consumption and provision additional GCP projects on the fly, so
    hussh-managed capacity grows by standing up the next project before a region
    fills. On Bring-Your-Own-Compute the service lives in the user's own project
    and the number is theirs, not ours.

    What it means for THIS setting: keep it at or below the per-project number the
    provisioner is currently filling. Setting it past 1000 for one project would
    pass our own check and then fail at Cloud Run -- after the registry row exists
    and after the person has been told their agent is being built, which is the
    least useful place for a limit to surface."""
    value = _int_from_value(_clean_env("PERSONAL_AGENT_MAX_PODS"), _PERSONAL_AGENT_MAX_PODS_DEFAULT)
    return value if value > 0 else _PERSONAL_AGENT_MAX_PODS_DEFAULT


# 7 days. Long enough that a developer who steps away for a week keeps a warm pod,
# short enough that an abandoned pod is not billed indefinitely.
_POD_IDLE_REAP_HOURS_DEFAULT = 168


def pod_idle_reap_hours() -> int:
    """Hours of inactivity after which a provisioned pod's HOST is torn down.

    Fleet hygiene for the reconcile sweep
    (``personal_agent_reconcile_worker``). Reaping removes only the compute --
    the registry row, the HusshID, and the A2A address all survive, so the agent
    re-provisions on the owner's next activity. Nothing is lost; a cold start is
    paid instead of an idle warm floor.

    Defaults to 168 (7 days). Unset, blank, non-numeric, and non-positive all FAIL
    SAFE back to that default: a bad value must never collapse the threshold to
    zero and reap a live fleet."""
    value = _int_from_value(_clean_env("HUSSH_POD_IDLE_REAP_HOURS"), _POD_IDLE_REAP_HOURS_DEFAULT)
    return value if value > 0 else _POD_IDLE_REAP_HOURS_DEFAULT


# A warm pod is a PAID always-on instance, so its silence is a fault and should be
# noticed in minutes, not hours. 300s tolerates several missed 60s heartbeats plus a
# revision roll, which is the difference between "we are deploying" and "it is down".
_POD_HEARTBEAT_INTERVAL_SECONDS_DEFAULT = 60
_POD_WARM_STALE_SECONDS_DEFAULT = 300


def pod_heartbeat_interval_seconds() -> int:
    """How often a pod reports in to the hub.

    Read by the POD, not the hub. The hub's staleness threshold
    (:func:`pod_warm_stale_seconds`) must stay comfortably above this or every
    normal gap between beats reads as a fault; the default pair leaves room for
    four consecutive misses.

    Fails safe to 60 on unset/blank/non-numeric/non-positive. A zero here would be a
    tight loop hammering the hub from every pod in the fleet at once."""
    value = _int_from_value(
        _clean_env("HUSSH_POD_HEARTBEAT_INTERVAL_SECONDS"),
        _POD_HEARTBEAT_INTERVAL_SECONDS_DEFAULT,
    )
    return value if value > 0 else _POD_HEARTBEAT_INTERVAL_SECONDS_DEFAULT


def pod_warm_stale_seconds() -> int:
    """Silence after which a WARM pod is considered stale and worth probing.

    Applies to ``liveness_mode='warm'`` rows only. An economy (scale-to-zero) pod is
    SUPPOSED to be silent when idle, so this threshold is meaningless for it and the
    evaluator never applies it there -- see ``pod_liveness_service``.

    Fails safe to 300 on unset/blank/non-numeric/non-positive. A zero would mark the
    entire warm fleet stale on the first pass and trigger a fleet-wide probe."""
    value = _int_from_value(
        _clean_env("HUSSH_POD_WARM_STALE_SECONDS"), _POD_WARM_STALE_SECONDS_DEFAULT
    )
    return value if value > 0 else _POD_WARM_STALE_SECONDS_DEFAULT


def pod_native_grounding_enabled() -> bool:
    """Let a pod ground its agent from its OWN records instead of a client blob.

    Default **OFF**. Grounding is client-mediated today: the browser holds the vault
    key, decrypts holdings locally and posts them back per turn, so the hub never
    holds the key. That is a real zero-knowledge property, and switching sources
    changes what the agent is told -- which is not a change to make implicitly.

    The reason to turn it on is that the current path requires a browser with an
    unlocked vault, so a pod-hosted agent, the iOS shell, an A2A call and any
    proactive turn all reach the model knowing nothing about the person they serve.
    See ``pkm_grounding_service`` for the ephemeral-key refusal this switch implies."""
    return _bool_from_value(_clean_env("HUSSH_POD_NATIVE_GROUNDING_ENABLED"), default=False)


def provision_on_ai_connection() -> bool:
    """Provision a user's agent when their AI connection verifies, not when they log in.

    Default **ON**, because it is the correct trigger and the old one was actively
    wasteful: firing off phone-verify put a billable, warm, heartbeating Cloud Run
    service behind an event that says nothing about whether the agent could ever
    think. A user who verified a phone and never connected a model got a pod that
    answered nothing, forever, at full price.

    It is still inert until ``PERSONAL_AGENT_ENABLED`` is on, so flipping this alone
    provisions nothing. Set it to false only to fall back to the legacy phone-verify
    trigger -- the two are mutually exclusive by construction (see
    ``actor_identity_service.schedule_provision_personal_agent``), because running
    both would race two provisions for one user."""
    return _bool_from_value(_clean_env("PERSONAL_AGENT_PROVISION_ON_AI_CONNECTION"), default=True)


def pod_files_model_project() -> str:
    """Read installed Files selection; capability admission owns any Dev bridge."""
    return os.getenv("GENAI_GOOGLE_CLOUD_PROJECT") or os.getenv("GOOGLE_CLOUD_PROJECT") or ""


def pod_managed_model_enabled() -> bool:
    """Allow a pod to serve a turn on the FLEET's model identity instead of the owner's.

    Default **OFF**, and the default is the product position rather than caution.
    "Own your AI. Own your data. Own your compute." is not marketing here -- an agent
    that quietly bills its thinking to a shared account owns none of the three, and
    one heavy user would spend a pool everyone depends on.

    It also costs the isolation story. The pod service account holds ZERO project
    roles, which is precisely what makes a compromised pod uninteresting. Serving
    turns from a fleet Vertex identity means granting ``aiplatform.user`` to every
    pod in the fleet, spending that property permanently.

    So a pod uses the OWNER'S key, supplied per turn and never stored. Turning this
    on is a deliberate choice for a cohort that has no key of their own, not a
    fallback a pod reaches for on its own."""
    return _bool_from_value(_clean_env("HUSSH_POD_MANAGED_MODEL_ENABLED"), default=False)


def pod_user_adc_enabled() -> bool:
    """Let a pod serve a turn on the OWNER'S OWN Vertex, in the owner's own project.

    Distinct from :func:`pod_managed_model_enabled`, and the distinction is the whole
    architecture. That flag spends hushh's fleet identity on someone's behalf; this one
    spends nothing of hushh's at all. Inside a BYOC pod the ambient credential IS the
    person's -- their project, their quota, their bill, their pod's own service account
    -- so this is what "own your AI, own your compute" actually resolves to once their
    cloud exists.

    Default **OFF** because it is only true where it is rendered, and it is rendered by
    ``UserGcpBackend`` alone. A hushh-managed pod that read this as on would reach for
    ambient ADC in HUSHH's project, which is the fleet identity by another name and
    exactly what the managed flag exists to gate. So this is set per pod at render time,
    never propagated from the hub's own environment.

    Read at turn time rather than baked into the image so revoking a person's Vertex
    access takes effect on their next turn rather than their next deploy."""
    return _bool_from_value(_clean_env("HUSSH_POD_USER_ADC_ENABLED"), default=False)


def pod_hosted_adc_enabled() -> bool:
    """Hosted private inference uses an explicit project and its own pod identity."""
    from hushh_mcp.services.private_gcp_deployment import hosted_runtime_deployment

    return hosted_runtime_deployment() is not None


def pod_storage_gateway_gcs_bucket() -> str:
    """Hub-side GCS bucket backing zero-role ``PrefixTokenObjectStore`` pods."""
    return _clean_env("HUSSH_POD_STORAGE_GATEWAY_GCS_BUCKET")


def pod_storage_gateway_gcs_prefix() -> str:
    """Optional prefix inside the Hub-side GCS storage gateway bucket."""
    return _clean_env("HUSSH_POD_STORAGE_GATEWAY_GCS_PREFIX").strip("/")


def pod_storage_gateway_local_root() -> str:
    """Optional local directory root backing the storage gateway in dev/tests."""
    return _clean_env("HUSSH_POD_STORAGE_GATEWAY_LOCAL_ROOT")


def pod_model_gateway_url() -> str:
    """Sentinel L7 Vertex Model Gateway base URL inside the sandbox cluster."""
    return _clean_env("HUSSH_MODEL_GATEWAY_URL").rstrip("/")


def pod_model_gateway_token() -> str:
    """Per-lease Sentinel surrogate token swapped for Vertex AI OAuth outside the sandbox."""
    return _clean_env("HUSSH_MODEL_GATEWAY_TOKEN")


def pod_sentinel_model_enabled() -> bool:
    """True when this pod should route managed Gemini calls through Sentinel's L7 gateway."""
    return pod_mode() and bool(pod_model_gateway_url() and pod_model_gateway_token())


def pod_turn_enabled() -> bool:
    """Let a POD serve an Agent One turn from its own process.

    Default **OFF**, and this is the switch that first makes a pod run the agent at
    all -- until it, no module mounted in a pod imported ``hushh_mcp.one_adk``, so a
    pod was a well-isolated shell with no agent in it.

    Checked together with ``pod_mode()``: on the hub the route must be absent, not
    merely disabled, because the hub already has a turn route and a second
    implementation of the same contract is free to drift from it."""
    return _bool_from_value(_clean_env("HUSSH_POD_TURN_ENABLED"), default=False)


def pod_autoheal_enabled() -> bool:
    """Kill-switch for auto-healing an unreachable pod by replacing its service.

    Default **OFF**, and independently of ``PERSONAL_AGENT_RECONCILE_ENABLED``,
    because healing MUTATES a live host: it rolls a new revision under someone's
    running agent. Detection and reporting are safe to run long before anyone is
    willing to let the fleet restart itself, so the two are separate switches and
    liveness evaluation stays useful with this off."""
    return _bool_from_value(_clean_env("HUSSH_POD_AUTOHEAL_ENABLED"), default=False)


def personal_agent_reconcile_enabled() -> bool:
    """Kill-switch for the personal-agent reconcile sweep (retry stalls, reap idle).

    Default **OFF**: the worker is never scheduled, and even an already-running
    loop goes inert on the next pass, so flipping this back to off stops the sweep
    with no redeploy. It is a second, independent switch on top of
    ``PERSONAL_AGENT_ENABLED`` because the sweep DELETES compute (idle reaping) --
    a destructive-to-hosts action that must be turned on deliberately, separately
    from turning the personal-agent surface on."""
    return _bool_from_value(_clean_env("PERSONAL_AGENT_RECONCILE_ENABLED"), default=False)


def umbrella_cell_replenisher_enabled() -> bool:
    """Enable autonomous warm-skeleton replenishment in ``dev`` Umbrella Compute Cells.

    Hard-fenced off outside ``deploy_lane() == "dev"`` so ``uat``, ``production``,
    and local/test harnesses never mutate cloud cell inventory unless explicitly
    running under Dev lane control alongside ``PERSONAL_AGENT_ENABLED``.
    """
    from hushh_mcp.services.dev_simulation_guard import deploy_lane  # noqa: PLC0415

    if deploy_lane() != "dev":
        return False
    if not personal_agent_enabled():
        return False
    return _bool_from_value(_clean_env("HUSSH_UMBRELLA_REPLENISHER_ENABLED"), default=True)


def umbrella_cell_auto_scaleout_enabled() -> bool:
    """Enable automatic horizontal cell scale-out above the 80% soft watermark in ``dev``."""
    if not umbrella_cell_replenisher_enabled():
        return False
    return _bool_from_value(_clean_env("HUSSH_UMBRELLA_CELL_AUTOSCALEOUT_ENABLED"), default=True)


def source_pod_retirement_sweep_enabled() -> bool:
    """Enable the 3-day two-key source-pod retirement sweep in ``dev`` only."""
    from hushh_mcp.services.dev_simulation_guard import deploy_lane  # noqa: PLC0415

    if deploy_lane() != "dev":
        return False
    if not personal_agent_enabled():
        return False
    return _bool_from_value(_clean_env("HUSSH_SOURCE_POD_RETIREMENT_SWEEP_ENABLED"), default=True)


def personal_agent_upgrade_sweep_enabled() -> bool:
    """Kill-switch for the pod IMAGE UPGRADE sweep inside the reconcile worker.

    Default **OFF**, and a third switch on top of ``PERSONAL_AGENT_ENABLED`` and
    ``PERSONAL_AGENT_RECONCILE_ENABLED``: the sweep REPLACES running pods' revisions
    across the fleet whenever the hub's ``HUSSH_ONE_POD_IMAGE`` moves, which is a
    fleet-wide rollout and must be turned on deliberately per lane. Off, the worker
    never reads a candidate and never calls an upgrade, so a hub deploy leaves every
    running pod exactly as it was (the pre-2026-09-02 behaviour, now a choice rather
    than a gap)."""
    return _bool_from_value(_clean_env("PERSONAL_AGENT_UPGRADE_SWEEP_ENABLED"), default=False)


def personal_agent_upgrade_approval_required() -> bool:
    """Require an owner-approved release before any image replacement.

    Automatic upgrade sweeps opt into this guard by default. An explicit value is
    still supported for staged rollout and local rehearsal; production deploys set
    the sweep and approval toggles together.
    """
    return _bool_from_value(
        _clean_env("PERSONAL_AGENT_UPGRADE_APPROVAL_REQUIRED"),
        default=personal_agent_upgrade_sweep_enabled(),
    )


_PERSONAL_AGENT_UPGRADE_BATCH_DEFAULT = 3


def personal_agent_upgrade_batch() -> int:
    """How many pods ONE reconcile pass may move to the current image.

    Small on purpose: an upgrade restarts a person's pod, and a bad image that
    passes its own startup probe is only found by the first few people it reaches.
    A pass every five minutes at the default therefore rolls a fleet gradually and
    leaves a window to flip the sweep off before it reaches everyone."""
    raw = _clean_env("PERSONAL_AGENT_UPGRADE_BATCH")
    try:
        value = int(raw) if raw else _PERSONAL_AGENT_UPGRADE_BATCH_DEFAULT
    except ValueError:
        value = _PERSONAL_AGENT_UPGRADE_BATCH_DEFAULT
    return max(1, value)


# Failed-pod count /health/ready tolerates before it calls the fleet degraded.
# Small on purpose: at dev fleet sizes (see _PERSONAL_AGENT_MAX_PODS_DEFAULT) a
# handful of wedged pods is already a signal, and the check is reported-only, so a
# false positive costs one string in a health body and never a rotation change.
_POD_FLEET_FAILED_THRESHOLD_DEFAULT = 5


def pod_fleet_health_signal_enabled() -> bool:
    """Kill-switch for the pod-fleet signal inside ``GET /health/ready``.

    Default **OFF**: the readiness body stays exactly what it is today --
    ``database`` and ``firebase_admin``, nothing else -- and the probe never reads
    the personal-agent registry. When **ON**, readiness ALSO reports a ``pod_fleet``
    check counting the per-user pods the fleet failed to stand up, so a broken fleet
    shows up in the check operators already watch instead of needing its own
    dashboard.

    The signal is observability only: reported, **never gating**. A fleet-wide pod
    failure must not simultaneously pull every control-plane instance out of
    rotation -- that turns a partial failure into a total one. ``api/routes/health.py``
    holds the fail-safe contract.

    Deliberately independent of ``PERSONAL_AGENT_ENABLED``: freezing new provisioning
    does not make the pods that are already broken stop mattering."""
    return _bool_from_value(_clean_env("POD_FLEET_HEALTH_SIGNAL_ENABLED"), default=False)


def pod_fleet_failed_threshold() -> int:
    """Failed-pod count ``/health/ready`` tolerates before it reports ``degraded``.

    Read only when ``pod_fleet_health_signal_enabled`` is on. A count at or below
    this reports ``ok``; strictly above it reports ``degraded``. ``0`` is a valid
    setting (report on the very first failure), which is why this fails safe on
    negative rather than on non-positive. Unset, blank, non-numeric, and negative
    all fall back to the default, so a typo cannot make the signal fire on every
    probe."""
    value = _int_from_value(
        _clean_env("POD_FLEET_FAILED_THRESHOLD"), _POD_FLEET_FAILED_THRESHOLD_DEFAULT
    )
    return value if value >= 0 else _POD_FLEET_FAILED_THRESHOLD_DEFAULT


def one_db_sessions_enabled() -> bool:
    """Feature flag: durable ADK ``DatabaseSessionService`` for One's runners.

    Default **OFF** -> ``InMemorySessionService`` (today's behavior: One's voice
    and text sessions are process-local, so a mid-conversation reconnect that
    lands on another worker starts with zero context). When **ON**, One's managed
    voice and text runners resolve a durable ``DatabaseSessionService`` on the
    existing Postgres so sessions survive worker changes -- the documented
    ``get_one_runner`` scale seam. Fail-safe: if the DB session service cannot be
    built the runner falls back to in-memory, so the live runtime degrades to
    today's behavior rather than failing to start. Gate the rollout on the
    voice-session write-load measurement the runner docstring calls for."""
    return _bool_from_value(_clean_env("ONE_DB_SESSIONS_ENABLED"), default=False)


def webauthn_enabled() -> bool:
    """Kill-switch for the server-side WebAuthn/FIDO2 ceremony (M14).

    Default **OFF**: the register/authenticate endpoints return 404 and no
    credential is verified or stored. When on, hussh performs real, server-verified
    passkey + hardware-key (Titan/YubiKey) ceremonies. Independent of the existing
    client-side vault-unlock PRF flow, which is unaffected either way."""
    return _bool_from_value(_clean_env("WEBAUTHN_ENABLED"), default=False)


def webauthn_mds_enabled() -> bool:
    """Kill-switch for FIDO Metadata Service (MDS) attestation verification (IA-2).

    Default **OFF**: a hardware key + user verification stays the honest
    ``AAL3-candidate``. When **ON**, an authenticator whose AAGUID is MDS-verified
    (FIDO-certified + uncompromised) elevates to real **AAL3**. Requires a
    provisioned, verified MDS extract at ``WEBAUTHN_MDS_BLOB_PATH``. See
    docs/reference/webauthn-aal3-mds.md."""
    return _bool_from_value(_clean_env("WEBAUTHN_MDS_ENABLED"), default=False)


def a2a_agent_card_enabled() -> bool:
    """Feature flag: serve the conformant A2A discovery card at
    ``/.well-known/agent-card.json``.

    Default **OFF** -> the standard well-known path returns 404 (today's contract).
    When **ON**, Agent One publishes a conformant A2A v1 AgentCard for external
    discovery / marketplace listing. Honest: the card declares the current HTTP+JSON
    invocation-preview transport via a capability extension, not full A2A v1 Tasks.
    See docs/reference/a2a-agent-card.md."""
    return _bool_from_value(_clean_env("A2A_AGENT_CARD_ENABLED"), default=False)


def pod_hub_identity_auth_enabled() -> bool:
    """Feature flag: let the hub accept a POD's Google ID token on the internal
    prompt-sync route, instead of a ``cap.agent.prompt.sync`` consent token.

    Default **OFF**, and the default is the security position rather than caution.
    Every pod runs as the SAME service account -- that is what lets that account hold
    no project roles -- so an ID token proves "a hussh pod is calling", never WHICH
    user's pod. Acceptance therefore rests on the pod's own asserted ``HUSSH_ID``,
    which is trustworthy exactly as far as the pod is. That matches the ``logical``
    tier's stated trust level and does NOT meet the bar for real users: turning this on
    where pods hold real holdings would let one compromised pod read another user's
    prompt. Cryptographic per-pod identity is the attested ``dedicated`` tier (M5).

    The same flag gates the cloud-neutral signed path (``pod_request_verifier``),
    whose per-pod Ed25519 key does distinguish pods; it needs dev-only migration 947.

    See ``docs/roadmap/personal-agent/pod-hub-data-path.md``.
    """
    return _bool_from_value(_clean_env("POD_HUB_IDENTITY_AUTH_ENABLED"), default=False)


def pod_hub_allowed_service_account() -> str:
    """The one service-account email whose ID tokens the hub will accept from a pod."""
    return _clean_env("POD_HUB_ALLOWED_SERVICE_ACCOUNT")


def pod_hub_expected_audience() -> str:
    """The audience a pod's ID token MUST carry for the hub to accept it.

    A pod mints its token audience-bound to the hub's base URL
    (``pod_hub_client._identity_token``), which is what stops that token being
    replayed against any other service. The hub has to check the other half: an
    unverified ``aud`` means a token the pod SA minted for a completely different
    audience is accepted here, and the whole decision collapses onto the email
    claim alone.

    Falls back to ``HUSSH_HUB_BASE_URL`` -- which is not a guess but the SAME
    value, read from the same variable, that the pod normalises to build its
    audience. Two independently-configured copies of one address is a silent
    divergence: set one and forget the other and every pod->hub call 401s with
    nothing in either log explaining why. Deriving both from one variable makes
    that failure unrepresentable.

    The override remains for the case the fallback cannot serve: a hub reached
    through a load balancer or custom domain, where the address a pod dials is
    not the address this service knows itself by.

    Neither set means REFUSE -- guessing an audience is the same as not checking
    one."""
    explicit = _clean_env("POD_HUB_EXPECTED_AUDIENCE")
    if explicit:
        return explicit.rstrip("/")
    # rstrip("/") mirrors pod_hub_client.hub_base_url() exactly. A trailing slash
    # on one side only would fail every verification while both values LOOK equal
    # in a console listing.
    return _clean_env("HUSSH_HUB_BASE_URL").rstrip("/")


_DARK_STAGE_API_HOSTS: frozenset[str] = frozenset(
    {
        "stage.api.hussh.ai",
        "stage.api.hussh.si",
        "stage.api.hushh.ai",
        "stage.api.hushh.si",
    }
)


def pod_hub_stage_base_url() -> str:
    """Explicit dark-stage Hub origin used alongside ``HUSSH_HUB_BASE_URL`` in production."""
    return _clean_env("HUSSH_STAGE_HUB_BASE_URL").rstrip("/")


def is_dark_stage_hub_host(
    raw_host: str | None, *, configured_stage_url: str | None = None
) -> bool:
    """Return True when ``raw_host`` matches the configured dark-stage Hub host or stage API alias."""
    stage_url = (
        configured_stage_url.strip().rstrip("/")
        if configured_stage_url is not None
        else pod_hub_stage_base_url()
    )
    if not stage_url or not raw_host:
        return False
    from urllib.parse import urlsplit  # noqa: PLC0415

    stage_host = (urlsplit(stage_url).hostname or "").strip().lower()
    if not stage_host:
        return False
    req_text = str(raw_host).strip().lower()
    candidate = req_text if "://" in req_text else f"https://{req_text}"
    req_host = (urlsplit(candidate).hostname or "").strip().lower()
    if not req_host:
        return False
    return req_host == stage_host or req_host in _DARK_STAGE_API_HOSTS


def pod_hub_stage_audience_for_host(raw_host: str | None) -> str | None:
    """Return the configured dark-stage Hub audience when HTTP Host matches it exactly.

    Reads only Cloud Run's preserved ``Host`` header (never ``X-Forwarded-Host``) so an
    immutable production revision can authenticate dark-stage sandbox pods on
    ``stage---consent-protocol-*.run.app`` or ``stage.api.hussh.ai`` and promote cleanly
    to 100% live traffic without rebuilding or relaxing Ed25519 audience checks.
    """
    stage_url = pod_hub_stage_base_url()
    if not is_dark_stage_hub_host(raw_host, configured_stage_url=stage_url):
        return None
    return stage_url


def pod_mode() -> bool:
    """Whether this process is a per-user personal-agent **pod** (not the fleet hub).

    Default **OFF** -> today's behavior: the process runs every fleet-wide
    background worker (the consent NOTIFY->FCM listener, the Gmail catch-up/watch
    renewal loop, and the consent-revocation sweep). Those workers are singletons
    of the shared control plane; a per-user pod must NOT run them, or a fleet of
    pods would each duplicate pushes, watch renewals, and revocation sweeps against
    shared state.

    When **ON** (``HUSSH_POD_MODE=1``, set by the pod deploy config), the process
    serves the pod entrypoint: One, specialists, owner-scoped HTTP and encrypted
    recovery. It holds no hub database credentials and schedules no hub model
    warmup or fleet-wide workers. This is the runtime half of the pod architecture
    (the deploy half is ``GcpBackend.render_deploy_config``)."""
    return _bool_from_value(_clean_env("HUSSH_POD_MODE"), default=False)


def pod_agent_memory_enabled() -> bool:
    """Kill-switch for per-pod agent memory (AGENTS.md, Agent Architecture Doctrine 1).

    Default **OFF**: every ADK ``Runner`` is built with ``memory_service=None``, exactly as
    today, and the agent remembers nothing between turns beyond session state.

    When **ON** *and* the process is a pod (``HUSSH_POD_MODE``), Private Agent One gets its
    own ``PodMemoryService`` — conversation, learned preference, and working context sealed
    under the pod's own key and scoped to the single owner that pod serves. It is never
    enabled in the shared multi-tenant hub: memory there would be cross-tenant leakage,
    which is why the doctrine keeps the hub dumb by default and why
    ``resolve_pod_memory_service`` checks ``pod_mode()`` before this flag.

    Memory is the agent-experience layer, not an information authority: PKM remains the
    zero-knowledge system of record. See docs/architecture/modules/memory.md."""
    return _bool_from_value(_clean_env("POD_AGENT_MEMORY_ENABLED"), default=False)


def consent_audit_chain_enabled() -> bool:
    """Kill-switch for the tamper-evident consent-audit receipt chain (AU-9/AU-10).

    Default **OFF**: consent events are written to ``consent_audit`` exactly as
    today; no receipt chain is computed or stored, and the write path is
    byte-for-byte unchanged. When **ON**, every consent event (grant/deny/revoke/
    request) is ALSO mirrored, fail-safe, into an append-only per-subject
    hash-chained + HMAC-signed ledger (``consent_audit_receipts``, migration 904)
    that ``verify_chain`` can replay to detect any dropped, reordered, or tampered
    event -- the FedRAMP-High / NIST 800-53 AU-9 (audit protection) + AU-10
    (non-repudiation) posture. The mirror never blocks the operational consent
    write: a chain-append failure is logged for reconcile and shows up as a gap
    ``verify_chain`` flags, rather than failing the consent event."""
    return _bool_from_value(_clean_env("CONSENT_AUDIT_CHAIN_ENABLED"), default=False)


def kms_key_resolution_enabled() -> bool:
    """Feature flag: resolve APP_SIGNING_KEY / VAULT_DATA_KEY by KMS envelope-
    decryption (SC-12/SC-28) instead of a plaintext env var.

    Default **OFF** -> the plaintext env var, byte-for-byte as today. When **ON**,
    each DEK is stored only as KMS-wrapped ciphertext (`*_CIPHERTEXT`) and unwrapped
    once at startup via the KEK named in `KMS_KEK_RESOURCE`; the hot path
    (HMAC/AES on the in-memory DEK) is unchanged. Enabling also requires the
    `google-cloud-kms` dependency (lazy-imported). See
    docs/reference/kms-key-custody.md."""
    return _bool_from_value(_clean_env("KMS_KEY_RESOLUTION_ENABLED"), default=False)


def kms_key_resolution_strict() -> bool:
    """Fail-closed toggle for KMS key resolution.

    Default **OFF** (fail-safe, dev): on a KMS misconfiguration or unwrap failure
    the resolver falls back to the plaintext env var with a warning, so enabling
    the flag cannot brick startup. When **ON** (production): startup fails closed
    rather than run on a fallback key."""
    return _bool_from_value(_clean_env("KMS_KEY_RESOLUTION_STRICT"), default=False)


def kai_analyze_durable_run_store_enabled() -> bool:
    """Kill switch for cross-process Kai run state (``kai_run_state``).

    Debate and portfolio-import runs live in the memory of the worker process
    that started them; this state is what lets any other process answer
    active-run, follow the run and cancel it. Every lane serves more than one
    worker process, so it is required for correctness and defaults ON. Set
    ``KAI_ANALYZE_DURABLE_RUN_STORE=false`` only as an emergency rollback."""
    return _bool_from_value(_clean_env("KAI_ANALYZE_DURABLE_RUN_STORE"), default=True)


def _fail_closed_kill_switch(env_name: str) -> bool:
    """Default-on connector kill switch that fails closed on any non-truthy value."""
    raw = _clean_env(env_name)
    if not raw:
        return True
    return raw.lower() in {"1", "true", "yes", "on", "enabled"}


def one_mail_enabled() -> bool:
    """Runtime kill switch for the Mail connector and Gmail routes/tools.

    Defaults on when unset or empty; set ``ONE_MAIL_ENABLED=false`` (or any
    non-truthy value) to disable Mail cleanly without a code revert."""
    return _fail_closed_kill_switch("ONE_MAIL_ENABLED")


def one_calendar_enabled() -> bool:
    """Runtime kill switch for the Calendar connector and Calendar routes/tools.

    Defaults on when unset or empty; set ``ONE_CALENDAR_ENABLED=false`` (or any
    non-truthy value) to disable Calendar cleanly without a code revert."""
    return _fail_closed_kill_switch("ONE_CALENDAR_ENABLED")


def one_location_enabled() -> bool:
    """Runtime kill switch for Location connector availability.

    Reads ``ONE_MAIN_CHAT_LOCATION_ENABLED``: defaults on when unset or empty;
    fails closed when set to ``false`` or any non-truthy value."""
    return _fail_closed_kill_switch("ONE_MAIN_CHAT_LOCATION_ENABLED")


def one_wallet_card_enabled() -> bool:
    """Feature flag: expose the Wallet Profile plane — the ``one_wallet_cards``
    table, the ``/api/one/wallet-card`` owner routes and the two unauthenticated
    public surfaces (card resolve and the signed ``.pkpass`` download). Defaults
    off; while off every wallet-card route answers as if the feature did not
    exist and no card is ever resolved."""
    return _bool_from_value(_clean_env("ONE_WALLET_CARD_ENABLED"), default=False)


def workos_sso_enabled() -> bool:
    """Feature flag: WorkOS enterprise SSO (``/api/auth/sso/*`` and
    ``/api/webhooks/workos``). Defaults off; while off every one of those routes
    answers as if it did not exist, and Firebase sign-in is untouched."""
    return _bool_from_value(_clean_env("WORKOS_SSO_ENABLED"), default=False)


def desktop_sign_in_enabled() -> bool:
    """Feature flag: desktop app sign-in through the browser
    (``/api/auth/desktop/*``). Defaults off; while off both routes answer as if
    they did not exist."""
    return _bool_from_value(_clean_env("DESKTOP_SIGN_IN_ENABLED"), default=False)


def one_career_enabled() -> bool:
    """Feature flag: the Career Agent's resume parsing route
    (``/api/one/career/resume/parse``). Defaults off; while off the route answers
    as if it did not exist."""
    return _bool_from_value(_clean_env("ONE_CAREER_ENABLED"), default=False)


def one_magic_intelligence_phase() -> int:
    """Explicit revision rollout: 0/off, 1–4/cohorts, 5/all verified-email UAT owners."""
    raw = _clean_env("ONE_MAGIC_INTELLIGENCE_PHASE", "0")
    return int(raw) if raw in {"0", "1", "2", "3", "4", "5"} else 0


def one_magic_intelligence_all_uat_enabled() -> bool:
    """General admission needs matching runtime and revision UAT provenance."""
    return (
        one_magic_intelligence_phase() == 5
        and _clean_env("ENVIRONMENT").lower() == "uat"
        and _clean_env("HUSHH_DEPLOY_ENV").lower() == "uat"
    )


def one_magic_intelligence_cohorts() -> tuple[tuple[str, ...], ...]:
    """Exact primary emails, read afresh; no client or token-claim roster."""
    return tuple(
        _csv_list(_clean_env(f"ONE_MAGIC_INTELLIGENCE_{cohort}_EMAILS"))
        for cohort in ("INNER_TEAM", "SENIOR_TEAM", "QA")
    )


def one_business_local_rehearsal_enabled(user_id: str, *, loopback: bool) -> bool:
    """Default-off localhost exception for the canonical UAT reviewer only."""
    return (
        loopback
        and _clean_env("ONE_BUSINESS_LOCAL_REHEARSAL_ENABLED").lower() == "true"
        and _clean_env("APP_REVIEW_MODE").lower() == "true"
        and _clean_env("ENVIRONMENT").lower() == "development"
        and _clean_env("APP_RUNTIME_PROFILE").lower() == "local"
        and not _clean_env("HUSHH_DEPLOY_ENV")
        and not _clean_env("K_SERVICE")
        and _clean_env("GOOGLE_CLOUD_PROJECT") == "hushh-pda-uat"
        and _clean_env("CLOUDSQL_INSTANCE_CONNECTION_NAME")
        == "hushh-pda-uat:us-central1:hushh-uat-pg"
        and _clean_env("DB_HOST") in {"localhost", "127.0.0.1"}
        and bool(user_id)
        and user_id == _clean_env("REVIEWER_UID")
    )


def get_wallet_pass_settings() -> WalletPassSettings:
    """Signing material for Apple Wallet ``.pkpass`` generation.

    Deliberately uncached: the PEMs are Cloud Run secret refs, so reading them
    per pass download keeps a rotated certificate live without a redeploy.
    Missing material yields empty strings, which makes ``is_complete`` False and
    lets the route degrade to the friendly 503 copy instead of raising.
    """
    return WalletPassSettings(
        team_identifier=_clean_env(WALLET_PASS_TEAM_IDENTIFIER_ENV) or "",
        pass_type_identifier=(
            _clean_env(WALLET_PASS_TYPE_IDENTIFIER_ENV) or _WALLET_PASS_TYPE_IDENTIFIER_DEFAULT
        ),
        cert_pem=_clean_env(WALLET_PASS_CERT_PEM_ENV) or "",
        key_pem=_clean_env(WALLET_PASS_KEY_PEM_ENV) or "",
        wwdr_pem=_clean_env(WALLET_PASS_WWDR_PEM_ENV) or "",
        provider=(_clean_env(WALLET_PASS_PROVIDER_ENV) or "local").lower(),
        api_base_url=_clean_env(WALLET_API_BASE_URL_ENV) or _WALLET_API_BASE_URL_DEFAULT,
        api_key=_clean_env(WALLET_API_KEY_ENV) or "",
    )


def wallet_artwork_provider_settings() -> tuple[bool, str]:
    """Non-secret, default-off provider policy; separate from signing settings."""
    return (
        _clean_env("HUSHH_WALLET_ARTWORK_PROVIDERS_ENABLED").lower() == "true",
        _clean_env("HUSHH_WALLET_ARTWORK_PROVIDERS_PATH"),
    )


def wallet_artwork_provider_credential(provider_id: str) -> str:
    """Read uncached server secret bindings; never merge them into public config."""
    raw = _clean_env("WALLET_ARTWORK_PROVIDER_CREDENTIALS_JSON")
    if len(raw) > 64 * 1024:
        raise ValueError("artwork_credentials_invalid")
    try:
        values = json.loads(raw or "{}")
        value = values.get(provider_id) if isinstance(values, dict) else None
    except (ValueError, TypeError):
        raise ValueError("artwork_credentials_invalid") from None
    if (
        not isinstance(value, str)
        or not 1 <= len(value) <= 4096
        or any(not 33 <= ord(char) <= 126 for char in value)
    ):
        raise ValueError("artwork_credentials_unavailable")
    return value


@lru_cache(maxsize=1)
def get_core_security_settings() -> CoreSecuritySettings:
    # KMS envelope resolution (SC-12 / SC-28): unwrap each DEK from KMS-wrapped
    # ciphertext when enabled; otherwise the plaintext env var, unchanged.
    from hushh_mcp.kms_key_resolver import resolve_key

    _kms_enabled = kms_key_resolution_enabled()
    _kms_strict = kms_key_resolution_strict()
    _kek = _clean_env(KMS_KEK_RESOURCE_ENV)

    app_signing_key = resolve_key(
        label=APP_SIGNING_KEY_ENV,
        plaintext=_clean_env(APP_SIGNING_KEY_ENV),
        wrapped_b64=_clean_env(APP_SIGNING_KEY_CIPHERTEXT_ENV),
        kek_resource=_kek,
        enabled=_kms_enabled,
        strict=_kms_strict,
    )
    if not app_signing_key or len(app_signing_key) < 32:
        raise ValueError(
            f"❌ {APP_SIGNING_KEY_ENV} must be set in .env and at least 32 characters long"
        )

    vault_data_key = resolve_key(
        label=VAULT_DATA_KEY_ENV,
        plaintext=_clean_env(VAULT_DATA_KEY_ENV),
        wrapped_b64=_clean_env(VAULT_DATA_KEY_CIPHERTEXT_ENV),
        kek_resource=_kek,
        enabled=_kms_enabled,
        strict=_kms_strict,
    )
    if not vault_data_key or len(vault_data_key) != 64:
        if pod_mode():
            # A pod mounts a bounded router allowlist and performs NO vault crypto:
            # every consumer of this key (agent chat, CRM connector secrets, the
            # nearby-presence HKDF) is hub-only. Requiring the key here anyway forced
            # every pod to be handed a vault key it never uses -- one more secret per
            # pod whose only function was satisfying an eager validator. In pod mode
            # the key is therefore allowed to be absent. It resolves to "" so any
            # accidental use fails LOUDLY at the call site (bytes.fromhex("") yields
            # an empty key every AEAD/HKDF constructor rejects), never silently with
            # a weak key. The hub path below is unchanged and still refuses to boot.
            logging.getLogger(__name__).info(
                "core_security.vault_data_key_absent pod_mode=1 -- vault crypto is "
                "unavailable in this process by design"
            )
            vault_data_key = ""
        else:
            raise ValueError(
                f"❌ {VAULT_DATA_KEY_ENV} must be a 64-character hex string (256-bit AES key)"
            )

    return CoreSecuritySettings(
        app_signing_key=app_signing_key,
        vault_data_key=vault_data_key,
        google_api_key=_clean_env("GOOGLE_API_KEY"),
        google_maps_api_key=_clean_env("GOOGLE_MAPS_API_KEY"),
        environment=_clean_env("ENVIRONMENT", "development").lower() or "development",
        agent_id=_clean_env("AGENT_ID", "agent_hushh_default") or "agent_hushh_default",
        hushh_hackathon=_bool_from_value(_clean_env("HUSHH_HACKATHON"), default=False),
        default_consent_token_expiry_ms=_int_from_value(
            _clean_env("DEFAULT_CONSENT_TOKEN_EXPIRY_MS"), 1000 * 60 * 60 * 24 * 7
        ),
        default_trust_link_expiry_ms=_int_from_value(
            _clean_env("DEFAULT_TRUST_LINK_EXPIRY_MS"), 1000 * 60 * 60 * 24 * 30
        ),
    )


@lru_cache(maxsize=1)
def get_firebase_credential_settings() -> FirebaseCredentialSettings:
    admin_credentials_json = _clean_env(FIREBASE_ADMIN_CREDENTIALS_JSON_ENV) or _clean_env(
        FIREBASE_SERVICE_ACCOUNT_JSON_ENV
    )
    return FirebaseCredentialSettings(
        admin_credentials_json=admin_credentials_json,
        auth_project_id=_clean_env(FIREBASE_AUTH_PROJECT_ID_ENV),
    )


@lru_cache(maxsize=1)
def get_app_runtime_settings() -> AppRuntimeSettings:
    return AppRuntimeSettings(
        environment=_clean_env("ENVIRONMENT", "development").lower() or "development",
        app_frontend_origin=_normalize_origin(_clean_env(APP_FRONTEND_ORIGIN_ENV)),
        runtime_profile=_clean_env("APP_RUNTIME_PROFILE").lower(),
        document_delivery_bucket=_clean_env("DOCUMENT_DELIVERY_BUCKET"),
        document_delivery_bucket_identity=_clean_env("DOCUMENT_DELIVERY_BUCKET_IDENTITY"),
    )


def clear_runtime_settings_caches() -> None:
    get_core_security_settings.cache_clear()
    get_firebase_credential_settings.cache_clear()
    get_app_runtime_settings.cache_clear()


def ensure_pod_sandbox_signing_key() -> str:
    """Provision an isolated per-sandbox signing key during virgin lease activation."""
    import secrets  # noqa: PLC0415

    existing = _clean_env(APP_SIGNING_KEY_ENV)
    if len(existing) >= 32:
        return existing
    generated = secrets.token_hex(32)
    os.environ[APP_SIGNING_KEY_ENV] = generated
    clear_runtime_settings_caches()
    return generated


hydrate_runtime_environment()


def pod_data_door_enabled() -> bool:
    """Let a keyless pod READ an owner's DB-backed specialist state through the hub.

    OFF by default, and the default is the security position. When off, a pod's
    DB-backed specialist (location first) returns ``runtime_unavailable`` exactly
    as today, because the pod holds no database credential and never will. When
    on, the pod turn couriers a per-turn, tightly-scoped grant to the hub broker,
    which runs the read on the owner's own project and returns a fail-closed
    PROJECTION (never the owner's wrapped private key, never raw coordinates).

    The door is READ-only by construction: the broker registry
    (``hushh_mcp.services.pod_data_door.POD_DATA_DOOR_READS``) maps a name to a
    read method and holds no write path at all. Writes stay on the directive
    transport -- the pod proposes, the browser executes on the owner's session --
    so this flag can never widen a pod's authority to MUTATE anything. Flipping
    it off is an instant, total rollback to the DB-wall behaviour."""
    return _bool_from_value(_clean_env("POD_DATA_DOOR_ENABLED"), default=False)


def personal_agent_delete_order_v2() -> bool:
    """Delete an account by deprovisioning the POD FIRST, then the data cascade,
    then the registry-row delete LAST.

    OFF by default. The legacy order runs the data cascade first and tears the pod
    down last -- which means a delete that 500s mid-cascade can leave a live,
    billing pod, and it forced ``revoke=False`` (the cascade had already wiped
    consent_audit). V2 inverts it: revoke the standing read and tear the host down
    while the row still names WHERE the pod lives, then run the cascade, then delete
    the recovery-anchor row last (so a mid-delete failure leaves a row that can
    still be recovered or re-deleted, not a half-deleted account). Flag-gated so the
    legacy path stays the instant fallback."""
    return _bool_from_value(_clean_env("PERSONAL_AGENT_DELETE_ORDER_V2"), default=False)


def personal_agent_reachability_gate() -> bool:
    """Let the wake path distinguish a GONE pod (service deleted) from a COLD one.

    OFF by default. When off, any non-200 health probe reports ``waking`` -- correct
    for a scaled-to-zero economy pod, but a pod whose Cloud Run service was DELETED
    then reports ``waking`` forever and the returning user hangs. When on, a non-200
    probe triggers one bounded backend check: only a confirmed ``gone`` (the service
    is truly absent) returns a fresh-setup signal; a transient probe error defaults
    to ``waking``, never a spurious fresh setup that would change the user's agent
    identity. Flag-gated so the extra backend call is opt-in."""
    return _bool_from_value(_clean_env("PERSONAL_AGENT_REACHABILITY_GATE"), default=False)


def personal_agent_fleet_reclaim_enabled() -> bool:
    """The DESTRUCTIVE arm of fleet reconciliation: delete a billing Cloud Run
    service that no active registry row claims -- in a possibly customer-owned
    project.

    OFF by default, and this default is a hard safety boundary, not caution:
    deleting compute in someone else's cloud is a founder decision, never an
    automated default. With this off the reconciler is REPORT-ONLY -- it names
    orphans, deletes nothing. The classification core does not even consult this;
    only the reclaim call does, so a report run can never destroy anything."""
    return _bool_from_value(_clean_env("PERSONAL_AGENT_FLEET_RECLAIM_ENABLED"), default=False)


def personal_agent_substrate_teardown_enabled() -> bool:
    """Let deprovision DELETE the BYOC substrate (KMS key, bucket, SA, Pub/Sub,
    scheduler) in the user's own project.

    OFF by default, and the default is an absolute safety boundary: this destroys
    the user's SEALED HOLDINGS (the CMEK bucket + KMS key) in a customer-owned
    project, and that is irreversible -- a KMS key cannot be un-destroyed. It is a
    founder decision, never an automated default. With this off, deprovision plans
    the teardown and logs what it WOULD delete, and deletes nothing. Even when on,
    the executor still requires an explicit dry_run=False -- two independent guards
    before a single resource is destroyed."""
    return _bool_from_value(_clean_env("PERSONAL_AGENT_SUBSTRATE_TEARDOWN_ENABLED"), default=False)


@dataclass(frozen=True)
class ManagedAISettings:
    project: str
    auth_mode: str
    text_model: str
    text_locations: tuple[str, ...]
    live_model: str
    live_location: str
    embedding_model: str
    config_hash: str


def _owner_adc_project() -> str:
    import re

    from hushh_mcp.services.compute_backend import BACKEND_USER_GCP
    from hushh_mcp.services.pod_owner_cloud import owner_cloud_provider

    project = str(os.getenv("GOOGLE_CLOUD_PROJECT") or "").strip()
    custody = re.fullmatch(
        r"projects/([^/]+)/locations/[^/]+/keyRings/[^/]+/cryptoKeys/[^/]+",
        str(os.getenv("HUSSH_POD_KMS_KEY") or "").strip(),
    )
    if (
        owner_cloud_provider() != BACKEND_USER_GCP
        or not str(os.getenv("HUSSH_ID") or "").strip()
        or custody is None
        or custody.group(1) != project
    ):
        raise RuntimeError("Owner ADC topology could not be verified")
    return project


def managed_ai_settings() -> ManagedAISettings:
    """Single managed AI contract. Infrastructure GOOGLE_CLOUD_PROJECT stays separate.

    Hosted revisions use the checked-in profile. Local development retains explicit
    environment overrides; surface-specific overrides cannot split hosted clients.
    """
    from hushh_mcp.managed_ai_config import load_profile, profile_hash, validate_profile

    hydrate_runtime_environment()
    env = (os.getenv("HUSHH_DEPLOY_ENV") or os.getenv("ENVIRONMENT") or "local").strip().lower()
    env = {"prod": "production", "staging": "uat", "development": "local", "test": "local"}.get(
        env, env
    )
    value = load_profile(env)
    from hushh_mcp.services.private_gcp_deployment import hosted_runtime_deployment

    hosted = hosted_runtime_deployment()
    if hosted is not None:
        value["project"] = hosted.model_project
        value["auth_mode"] = "vertex_adc"
    elif pod_user_adc_enabled():
        project = _owner_adc_project()
        value["project"] = project
        value["auth_mode"] = "vertex_adc"
    elif env == "local":
        overrides = {
            "project": "GENAI_GOOGLE_CLOUD_PROJECT",
            "auth_mode": "HUSHH_GENAI_AUTH_MODE",
            "text_model": "HUSSH_GEMINI_TEXT_MODEL",
            "live_model": "VERTEX_LIVE_MODEL_ID",
            "live_location": "VERTEX_LIVE_LOCATION",
        }
        for key, variable in overrides.items():
            if str(os.getenv(variable) or "").strip():
                value[key] = os.environ[variable].strip()
        if not os.getenv("GENAI_GOOGLE_CLOUD_PROJECT"):
            for variable in (
                "GOOGLE_CLOUD_PROJECT",
                "GCP_PROJECT",
                "GOOGLE_PROJECT",
                "GCLOUD_PROJECT",
                "VERTEX_PROJECT_ID",
            ):
                if os.getenv(variable):
                    value["project"] = os.environ[variable].strip()
                    break
        locations = os.getenv("HUSHH_VERTEX_LOCATIONS")
        primary = os.getenv("GOOGLE_CLOUD_LOCATION")
        if locations or primary:
            value["text_locations"] = list(
                dict.fromkeys(filter(None, [primary, *(locations or "").split(",")]))
            )
    value["live_location"] = value["live_location"].lower()
    validate_profile(value, local=env == "local")
    digest = profile_hash(value)
    return ManagedAISettings(
        **{**value, "text_locations": tuple(value["text_locations"])}, config_hash=digest
    )


def managed_live_model_override() -> str:
    """Resolve the managed AI Live model pin inside the approved settings module.

    Hosted Cloud Run revisions and Confidential Sandbox pods inject
    `VERTEX_LIVE_MODEL_ID` from `config/managed-ai-runtime.json`. When a pod
    routes through the Sentinel model gateway without an explicit pin, use
    `managed_ai_settings().live_model`. Local non-Sentinel callers without an
    explicit pin return `""` so callers fall back to the authored manifest.
    """
    explicit = str(os.getenv("VERTEX_LIVE_MODEL_ID") or "").strip()
    if explicit:
        return explicit
    if pod_sentinel_model_enabled():
        try:
            return str(managed_ai_settings().live_model or "").strip()
        except RuntimeError:
            return ""
    return ""


# Compatibility exports retain the public runtime settings API.
one_business_directory_enabled = one_feature_settings.one_business_directory_enabled
one_profile_research_enabled = one_feature_settings.one_profile_research_enabled
one_todo_suggestions_enabled = one_feature_settings.one_todo_suggestions_enabled
one_finance_cross_agent_flywheel_enabled = (
    one_feature_settings.one_finance_cross_agent_flywheel_enabled
)
