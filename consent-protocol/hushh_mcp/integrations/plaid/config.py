"""Plaid runtime configuration helpers.

This module isolates environment parsing and redirect/webhook validation from
Kai's higher-level brokerage orchestration service.
"""

from __future__ import annotations

import logging
import os
import re
from dataclasses import dataclass
from typing import Any, Literal
from urllib.parse import urlsplit, urlunsplit

from hushh_mcp.runtime_settings import get_app_runtime_settings
from hushh_mcp.services.oauth_redirect_policy import allowed_oauth_callback_uris

logger = logging.getLogger(__name__)

_PLAID_BASE_URLS = {
    "sandbox": "https://sandbox.plaid.com",
    "development": "https://development.plaid.com",
    "production": "https://production.plaid.com",
}
_TX_HISTORY_DAYS_DEFAULT = 730
_DEFAULT_COUNTRY_CODES = ["US"]
_DEFAULT_LANGUAGE = "en"
_DEFAULT_CLIENT_NAME = "Hussh One"
_DEFAULT_MANUAL_ENTRY_ENABLED = False
_DEFAULT_CRYPTO_WALLET_ENABLED = False
_DEFAULT_REDIRECT_PATH = "/one/kai/plaid/oauth/return"
_LEGACY_REDIRECT_PATH = "/kai/plaid/oauth/return"
_DEFAULT_WEBHOOK_PATH = "/api/kai/plaid/webhook"
# Plaid's Android SDK identifies the app by package name instead of an OAuth
# redirect URI: `/link/token/create` must carry `android_package_name` and must
# not carry `redirect_uri`. The value is the Android application id (public,
# not a secret) and must also be allowlisted in the Plaid Dashboard.
_DEFAULT_ANDROID_PACKAGE_NAME = "com.hussh.app"
_ANDROID_PACKAGE_NAME_PATTERN = re.compile(r"^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$")

PlaidLinkPlatform = Literal["web", "ios", "android"]


def _clean_text(value: Any, *, default: str = "") -> str:
    if not isinstance(value, str):
        return default
    text = value.strip()
    return text or default


def _normalize_client_name(value: Any) -> str:
    # Older deployments still supply former public brands as overrides.
    name = _clean_text(value, default=_DEFAULT_CLIENT_NAME)
    return (
        _DEFAULT_CLIENT_NAME
        if name.casefold() in {"hushh kai", "hussh kai", "agent one", "agentone"}
        else name
    )


def _to_bool(value: Any, *, default: bool = False) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        return value.strip().lower() in {"1", "true", "yes", "on"}
    if isinstance(value, (int, float)):
        return bool(value)
    return default


def _to_int(value: Any, *, default: int = 0) -> int:
    try:
        return int(str(value).strip())
    except Exception:
        return default


def _normalize_redirect_uri(value: str | None) -> str | None:
    raw = _clean_text(value)
    if not raw:
        return None
    parsed = urlsplit(raw)
    if parsed.scheme != "https" or not parsed.netloc:
        return None
    path = parsed.path or "/"
    return urlunsplit((parsed.scheme, parsed.netloc, path, "", ""))


def normalize_link_platform(value: Any) -> PlaidLinkPlatform:
    """Map a client-reported Link runtime to a known platform, defaulting to web.

    Clients that predate the field send nothing and keep today's web/iOS
    behaviour (redirect URI, no package name).
    """
    text = _clean_text(value).lower()
    if text == "android":
        return "android"
    if text == "ios":
        return "ios"
    return "web"


def _normalize_android_package_name(value: str | None) -> str:
    raw = _clean_text(value)
    if not raw:
        return _DEFAULT_ANDROID_PACKAGE_NAME
    if not _ANDROID_PACKAGE_NAME_PATTERN.match(raw):
        logger.warning("plaid.android_package_name_invalid_ignored raw_value=%s", raw)
        return _DEFAULT_ANDROID_PACKAGE_NAME
    return raw


def _normalize_webhook_url(value: str | None) -> str | None:
    raw = _clean_text(value)
    if not raw:
        return None
    if any(marker in raw for marker in ("<", ">", "{", "}", "${")):
        return None
    parsed = urlsplit(raw)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        return None
    if any(char.isspace() for char in parsed.netloc):
        return None
    path = parsed.path or _DEFAULT_WEBHOOK_PATH
    return urlunsplit((parsed.scheme, parsed.netloc, path, "", ""))


@dataclass(frozen=True)
class PlaidRuntimeConfig:
    environment: str
    base_url: str
    client_id: str
    secret: str
    country_codes: list[str]
    language: str
    client_name: str
    webhook_url: str | None
    frontend_url: str | None
    redirect_path: str
    redirect_uri: str | None
    tx_history_days: int
    manual_entry_enabled: bool
    crypto_wallet_enabled: bool
    android_package_name: str = _DEFAULT_ANDROID_PACKAGE_NAME

    @property
    def configured(self) -> bool:
        return bool(self.client_id and self.secret)

    @classmethod
    def from_env(cls, *, environment_override: str | None = None) -> "PlaidRuntimeConfig":
        """Build the runtime config, optionally overriding the Plaid environment.

        ``environment_override`` only takes effect locally
        (``ENVIRONMENT=development``) and only when a matching secret is
        configured. This lets local development offer a second "Production"
        Plaid connect flow alongside the default sandbox one, without ever
        changing behavior in UAT/production, where the environment is fixed
        by ``PLAID_ENV``/``BACKEND_RUNTIME_CONFIG_JSON``.
        """
        app_runtime = get_app_runtime_settings()
        is_local = app_runtime.environment == "development"
        environment = _clean_text(
            os.getenv("PLAID_ENV") or os.getenv("PLAID_ENVIRONMENT"),
            default="sandbox",
        ).lower()
        if environment == "sandbox":
            secret = _clean_text(os.getenv("PLAID_SANDBOX_SECRET") or os.getenv("PLAID_SECRET"))
        elif environment == "production":
            secret = _clean_text(os.getenv("PLAID_PRODUCTION_SECRET") or os.getenv("PLAID_SECRET"))
        else:
            secret = _clean_text(os.getenv("PLAID_SECRET"))
        normalized_override = _clean_text(environment_override).lower() or None
        if is_local and normalized_override and normalized_override != environment:
            override_secret = _clean_text(
                os.getenv("PLAID_LOCAL_PRODUCTION_SECRET")
                or (
                    os.getenv("PLAID_PRODUCTION_SECRET")
                    if normalized_override == "production"
                    else ""
                )
                or (os.getenv("PLAID_SANDBOX_SECRET") if normalized_override == "sandbox" else "")
            )
            if normalized_override in {"production", "sandbox"} and override_secret:
                environment = normalized_override
                secret = override_secret
            elif normalized_override in _PLAID_BASE_URLS:
                logger.warning(
                    "plaid.environment_override_ignored_missing_secret override=%s",
                    normalized_override,
                )
        base_url = _PLAID_BASE_URLS.get(environment, _PLAID_BASE_URLS["sandbox"])
        frontend_url = app_runtime.app_frontend_origin or None
        redirect_path = _clean_text(
            os.getenv("PLAID_REDIRECT_PATH"),
            default=_DEFAULT_REDIRECT_PATH,
        )
        if not redirect_path.startswith("/"):
            redirect_path = f"/{redirect_path}"
        redirect_path = redirect_path or _DEFAULT_REDIRECT_PATH

        raw_explicit_redirect_uri = _clean_text(
            os.getenv("PLAID_REDIRECT_URI") or os.getenv("PLAID_OAUTH_REDIRECT_URI")
        )
        explicit_redirect_uri = _normalize_redirect_uri(raw_explicit_redirect_uri)
        if raw_explicit_redirect_uri and explicit_redirect_uri is None:
            logger.warning(
                "plaid.redirect_uri_invalid_ignored raw_value=%s",
                raw_explicit_redirect_uri,
            )
        redirect_uri = explicit_redirect_uri
        if redirect_uri is None and frontend_url:
            parsed = urlsplit(frontend_url)
            if parsed.scheme == "https" and parsed.netloc:
                redirect_uri = urlunsplit((parsed.scheme, parsed.netloc, redirect_path, "", ""))

        raw_country_codes = _clean_text(os.getenv("PLAID_COUNTRY_CODES"))
        if raw_country_codes:
            country_codes = [
                chunk.strip().upper() for chunk in raw_country_codes.split(",") if chunk.strip()
            ]
        else:
            country_codes = list(_DEFAULT_COUNTRY_CODES)

        tx_history_days = max(
            30,
            _to_int(
                os.getenv("PLAID_TX_HISTORY_DAYS"),
                default=_TX_HISTORY_DAYS_DEFAULT,
            ),
        )

        raw_webhook_url = _clean_text(os.getenv("PLAID_WEBHOOK_URL"))
        webhook_url = _normalize_webhook_url(raw_webhook_url)
        if raw_webhook_url and webhook_url is None:
            logger.warning(
                "plaid.webhook_url_invalid_ignored raw_value=%s",
                raw_webhook_url,
            )

        if webhook_url is None and frontend_url:
            frontend_parts = urlsplit(frontend_url)
            if frontend_parts.scheme == "https" and frontend_parts.netloc:
                derived_webhook_url = urlunsplit(
                    (
                        frontend_parts.scheme,
                        frontend_parts.netloc,
                        _DEFAULT_WEBHOOK_PATH,
                        "",
                        "",
                    )
                )
                webhook_url = _normalize_webhook_url(derived_webhook_url)

        return cls(
            environment=environment,
            base_url=base_url,
            client_id=_clean_text(os.getenv("PLAID_CLIENT_ID")),
            secret=secret,
            country_codes=country_codes or list(_DEFAULT_COUNTRY_CODES),
            language=_clean_text(os.getenv("PLAID_LANGUAGE"), default=_DEFAULT_LANGUAGE),
            client_name=_normalize_client_name(os.getenv("PLAID_CLIENT_NAME")),
            webhook_url=webhook_url,
            frontend_url=frontend_url,
            redirect_path=redirect_path,
            redirect_uri=redirect_uri,
            tx_history_days=tx_history_days,
            manual_entry_enabled=_to_bool(
                os.getenv("PLAID_INVESTMENTS_MANUAL_ENTRY_ENABLED"),
                default=_DEFAULT_MANUAL_ENTRY_ENABLED,
            ),
            crypto_wallet_enabled=_to_bool(
                os.getenv("PLAID_INVESTMENTS_CRYPTO_WALLET_ENABLED"),
                default=_DEFAULT_CRYPTO_WALLET_ENABLED,
            ),
            android_package_name=_normalize_android_package_name(
                os.getenv("PLAID_ANDROID_PACKAGE_NAME")
            ),
        )

    def to_status(self) -> dict[str, Any]:
        return {
            "configured": self.configured,
            "environment": self.environment,
            "base_url": self.base_url,
            "redirect_path": self.redirect_path,
            "redirect_uri": self.redirect_uri,
            "webhook_configured": bool(self.webhook_url),
            "webhook_url": self.webhook_url,
        }

    def resolve_redirect_uri(self, requested_redirect_uri: str | None = None) -> str | None:
        default_redirect_uri = self.redirect_uri
        requested = _normalize_redirect_uri(requested_redirect_uri)
        if requested is None:
            return default_redirect_uri

        requested_parts = urlsplit(requested)
        allowed_paths = {
            self.redirect_path,
            _DEFAULT_REDIRECT_PATH,
            _LEGACY_REDIRECT_PATH,
        }
        if requested_parts.path not in allowed_paths:
            raise RuntimeError("Plaid redirect URI must use the configured One callback path.")

        allowed = _normalize_redirect_uri(default_redirect_uri)
        if allowed is None:
            raise RuntimeError("Plaid redirect URI requires a configured frontend origin.")
        allowed_callback = urlunsplit((*urlsplit(allowed)[:2], requested_parts.path, "", ""))
        if requested not in allowed_oauth_callback_uris(allowed_callback):
            raise RuntimeError("Plaid redirect URI does not match the configured frontend origin.")

        return requested

    def apply_link_platform(
        self,
        payload: dict[str, Any],
        *,
        platform: Any,
        requested_redirect_uri: str | None,
    ) -> str | None:
        """Set the platform-specific `/link/token/create` fields on ``payload``.

        Android (Plaid's native SDK) gets ``android_package_name`` and never a
        ``redirect_uri``; Plaid rejects the pair, and the SDK owns the OAuth
        return itself. Web and iOS resolve the redirect URI exactly as before.
        Returns the redirect URI actually sent, which is ``None`` on Android,
        so no OAuth resume session is minted for it.
        """
        if normalize_link_platform(platform) == "android":
            payload.pop("redirect_uri", None)
            payload["android_package_name"] = self.android_package_name
            return None
        resolved_redirect_uri = self.resolve_redirect_uri(requested_redirect_uri)
        if resolved_redirect_uri:
            payload["redirect_uri"] = resolved_redirect_uri
        return resolved_redirect_uri


def local_plaid_environment_choices() -> list[str]:
    """Environments the local backend can offer as separate connect buttons.

    Always includes the default configured environment. Additionally
    includes "production" when running locally (``ENVIRONMENT=development``)
    and ``PLAID_LOCAL_PRODUCTION_SECRET`` is set. Returns a single-item list
    everywhere else (UAT/production), since those environments are fixed by
    ``PLAID_ENV``/``BACKEND_RUNTIME_CONFIG_JSON`` and must not offer a
    same-request environment switch.
    """
    app_runtime = get_app_runtime_settings()
    default_environment = _clean_text(
        os.getenv("PLAID_ENV") or os.getenv("PLAID_ENVIRONMENT"),
        default="sandbox",
    ).lower()
    choices = [default_environment]
    is_local = app_runtime.environment == "development"
    if (
        is_local
        and default_environment != "production"
        and _clean_text(os.getenv("PLAID_LOCAL_PRODUCTION_SECRET"))
    ):
        choices.append("production")
    return choices
