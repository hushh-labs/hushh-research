"""Local Vertex credential helpers; never rewrite the developer's shared ADC files."""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import threading
from datetime import datetime, timedelta, timezone
from typing import Any
from urllib.parse import urlencode

import google.auth
from google.auth import impersonated_credentials
from google.auth.credentials import Credentials as BaseCredentials
from google.auth.exceptions import DefaultCredentialsError, RefreshError, TransportError
from google.oauth2.credentials import Credentials as UserCredentials

DEV_VERTEX_PROJECT = "hushh-pda-dev"
DEFAULT_DEV_LOCAL_VERTEX_SA = "dev-local-vertex@hushh-pda-dev.iam.gserviceaccount.com"
LOCAL_VERTEX_IMPERSONATE_SA_ENV = "HUSHH_LOCAL_VERTEX_IMPERSONATE_SA"
_CLOUD_PLATFORM_SCOPES = ("https://www.googleapis.com/auth/cloud-platform",)
_LOCAL_ENV_VALUES = {"", "development", "local"}
_LOCAL_PROFILE_VALUES = {"", "local"}
_OPT_OUT_VALUES = {"none", "off", "false", "0", "disabled"}
_SA_EMAIL_RE = re.compile(
    r"^[a-z][a-z0-9-]{4,28}[a-z0-9]@[a-z][a-z0-9-]{4,28}[a-z0-9]\.iam\.gserviceaccount\.com$"
)
_IMPERSONATED_CACHE: dict[tuple[str, str], BaseCredentials] = {}
_IMPERSONATED_LOCK = threading.Lock()


def _is_local_runtime() -> bool:
    return (
        not os.getenv("K_SERVICE", "").strip()
        and not os.getenv("KUBERNETES_SERVICE_HOST", "").strip()
        and not os.getenv("HUSHH_DEPLOY_ENV", "").strip()
        and os.getenv("ENVIRONMENT", "").strip().lower() in _LOCAL_ENV_VALUES
        and os.getenv("APP_RUNTIME_PROFILE", "").strip().lower() in _LOCAL_PROFILE_VALUES
    )


def clear_local_impersonation_cache() -> None:
    """Clear process-local cached impersonated credentials (used by tests)."""
    with _IMPERSONATED_LOCK:
        _IMPERSONATED_CACHE.clear()


def local_cli_credentials() -> UserCredentials | None:
    account = os.getenv("HUSHH_LOCAL_GCLOUD_ACCOUNT", "").strip()
    if not account:
        return None
    if (
        os.getenv("ENVIRONMENT", "").strip().lower() != "development"
        or os.getenv("APP_RUNTIME_PROFILE", "").strip().lower() != "local"
        or os.getenv("HUSHH_DEPLOY_ENV", "").strip()
        or os.getenv("K_SERVICE", "").strip()
        or not re.fullmatch(r"[A-Za-z0-9._+%-]+@[A-Za-z0-9.-]+", account)
    ):
        raise RuntimeError("Explicit CLI credentials are restricted to the local runtime")

    def refresh(request: Any, scopes: Any = None) -> tuple[str, datetime]:
        del scopes
        executable = shutil.which("gcloud")
        if not executable:
            raise RefreshError("Local Google Cloud CLI is unavailable")
        try:
            result = subprocess.run(  # noqa: S603 - resolved executable, validated account, no shell
                [executable, "auth", "print-access-token", f"--account={account}", "--quiet"],
                capture_output=True,
                text=True,
                timeout=15,
                check=True,
            )
            token = result.stdout.strip()
            if not token or any(char.isspace() for char in token):
                raise ValueError("Invalid token response")
            # gcloud may return a cached token. Use its real remaining lifetime,
            # and verify the selected identity without putting credentials in URLs.
            response = request(
                url="https://oauth2.googleapis.com/tokeninfo",
                method="POST",
                body=urlencode({"access_token": token}).encode(),
                headers={"Content-Type": "application/x-www-form-urlencoded"},
                timeout=10,
            )
            metadata = json.loads(response.data)
            remaining = int(metadata.get("expires_in", 0))
            if response.status != 200 or metadata.get("email") != account or remaining <= 300:
                raise ValueError("Invalid token identity or lifetime")
            expiry = datetime.now(timezone.utc).replace(tzinfo=None) + timedelta(
                seconds=remaining - 30
            )
        except (
            OSError,
            subprocess.SubprocessError,
            ValueError,
            TypeError,
            AttributeError,
            TransportError,
        ):
            # Provider output can contain credentials. Never attach it to errors/logs.
            raise RefreshError("Local workspace authentication needs reauthentication") from None
        return token, expiry

    return UserCredentials(token=None, refresh_handler=refresh)


def local_dev_impersonated_credentials(project: str | None) -> BaseCredentials | None:
    """Wrap local human ADC in short-lived keyless Dev Vertex SA impersonation.

    Interactive personal accounts are denied direct Vertex AI calls org-wide so
    IDE sessions cannot trigger unbudgeted frontier-model burn. When running the
    application locally against ``hushh-pda-dev`` with standard user ADC, wrap
    that user credential in short-lived (1-hour) impersonation of
    ``dev-local-vertex@hushh-pda-dev.iam.gserviceaccount.com`` automatically so
    developers need zero manual impersonation flags and zero static JSON keys.
    """
    raw_override = os.getenv(LOCAL_VERTEX_IMPERSONATE_SA_ENV, "").strip()
    if raw_override.lower() in _OPT_OUT_VALUES:
        return None
    if not _is_local_runtime():
        if raw_override:
            raise RuntimeError(
                "Local Vertex service-account impersonation is restricted to the local runtime"
            )
        return None

    clean_project = str(project or "").strip()
    if raw_override:
        if not _SA_EMAIL_RE.fullmatch(raw_override):
            raise ValueError("Invalid local Vertex impersonation service account")
        target_sa = raw_override
    elif clean_project == DEV_VERTEX_PROJECT:
        target_sa = DEFAULT_DEV_LOCAL_VERTEX_SA
    else:
        return None

    cache_key = (clean_project, target_sa)
    with _IMPERSONATED_LOCK:
        cached = _IMPERSONATED_CACHE.get(cache_key)
        if cached is not None:
            return cached

    try:
        source_credentials, _ = google.auth.default(scopes=list(_CLOUD_PLATFORM_SCOPES))
    except DefaultCredentialsError:
        return None

    # Only wrap raw human user ADC; never double-impersonate an already
    # impersonated credential or a service/metadata workload identity.
    if not isinstance(source_credentials, UserCredentials):
        return None

    wrapped = impersonated_credentials.Credentials(
        source_credentials=source_credentials,
        target_principal=target_sa,
        target_scopes=list(_CLOUD_PLATFORM_SCOPES),
        lifetime=3600,
        quota_project_id=clean_project or None,
    )
    with _IMPERSONATED_LOCK:
        _IMPERSONATED_CACHE[cache_key] = wrapped
    return wrapped
