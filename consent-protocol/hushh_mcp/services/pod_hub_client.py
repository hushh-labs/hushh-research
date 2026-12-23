"""The pod's ONE authenticated door to the hub.

A pod must never hold Postgres credentials. Giving it any would undo the property the
zero-role pod identity buys: `hussh-one-pod` holds no project roles, so a compromised
pod cannot reach the database at all. Everything a pod needs from the data plane
therefore travels pod -> hub -> Postgres, over exactly this client, so there is a
single auditable egress path rather than a scatter of ad-hoc calls.

**Keyless by construction.** The credential is a Google ID token minted from the
instance metadata server against the pod's own runtime service account -- no bearer
secret is stored in the pod, nothing to rotate, nothing to leak from the deploy
artifact. It matches how BYOC-USER-GCP.md wants a user-hosted pod to authenticate,
so the same client works when the pod runs in the user's own project.

**Identity depends on deployment.** BYOC uses the owner's runtime service account;
the hub verifies its Google identity and binds that account to the registry entry
for the asserted ``HUSSH_ID``. The managed/simulation path accepts the configured
fleet account, which does not independently distinguish owners. Neither path alone
proves workload attestation. Hub acceptance remains flag-gated; each protected route
must also enforce its own current assignment and information/action authority.

**Every request is also signed** (``pod_request_signing``) with the Ed25519 key the
pod derives from its own X25519 key -- the one identity that works on every cloud.
On Google Cloud the ID token still rides alongside it during the transition; where
no metadata server exists (Azure) the signature is the pod's whole identity. The
body is serialised ONCE and sent as those exact bytes, so the signed body is the
sent body.
"""

from __future__ import annotations

import json as _json
import logging
import os
import threading
import time
from dataclasses import dataclass
from typing import Any, Optional
from urllib.parse import urlsplit

import requests  # type: ignore[import-untyped]

_DEFAULT_REQUESTS_MODULE = requests
_DEFAULT_REQUESTS_GET = requests.get
_DEFAULT_REQUESTS_POST = requests.post

logger = logging.getLogger(__name__)

_METADATA_IDENTITY_URL = (
    "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity"
)
_METADATA_HEADERS = {"Metadata-Flavor": "Google"}

# Headers the pod sends alongside the ID token. The hub reads the asserted identity
# from these; see the module docstring for exactly how far that assertion goes.
POD_IDENTITY_HEADER = "X-Hushh-Pod-Id"
POD_SPACE_HEADER = "X-Hushh-Pod-Space"

# Re-mint slightly before expiry rather than on it, so a call in flight never races
# the boundary. Cloud Run identity tokens are ~1h.
_TOKEN_REFRESH_SKEW_SECONDS = 300

# Off Google Cloud there is no metadata server. Asking again on every call would
# spend a failed lookup per request, so an absence is remembered this long and the
# request goes out signed only.
_METADATA_ABSENT_RETRY_SECONDS = 60
_METADATA_PROBE_TIMEOUT_SECONDS = 1.5
_PROCESS_METADATA_LOCK = threading.Lock()
_PROCESS_METADATA_ABSENT_UNTIL = 0.0


def _metadata_identity_disabled() -> bool:
    raw = (os.getenv("HUSSH_POD_METADATA_IDENTITY_DISABLED") or "").strip().lower()
    return raw in {"1", "true", "yes", "on"}


def _is_process_metadata_absent(now: float) -> bool:
    with _PROCESS_METADATA_LOCK:
        return now < _PROCESS_METADATA_ABSENT_UNTIL


def _mark_process_metadata_absent(until: float) -> None:
    global _PROCESS_METADATA_ABSENT_UNTIL
    with _PROCESS_METADATA_LOCK:
        if until > _PROCESS_METADATA_ABSENT_UNTIL:
            _PROCESS_METADATA_ABSENT_UNTIL = until


@dataclass(frozen=True)
class VerifiedOwnerPod:
    """Verified Google caller identity, retained for transaction-time fencing."""

    hushh_id: str
    service_account: str


class PodHubUnavailable(RuntimeError):
    """The hub could not be reached or refused the pod. Never fabricate a fallback."""

    def __init__(self, message: str = "", *, reason_code: str = "") -> None:
        super().__init__(message)
        self.reason_code = reason_code


def hub_base_url() -> Optional[str]:
    """Base URL of the hub this pod reads through, or None when unconfigured."""
    return (os.getenv("HUSSH_HUB_BASE_URL") or "").strip().rstrip("/") or None


_SIGNING_IN_PROGRESS = threading.local()


def _resolve_request_signing_epoch(path: str) -> Optional[int]:
    """Resolve `signing_epoch()` without chicken-and-egg storage/DEK bootstrap recursion.

    Custody/storage bootstrap endpoints (`/api/one/pod/custody/*`) mint the very
    storage bearer or DEK that `read_pod_role()` would otherwise need to read
    `keys/pod-role.bin`. On those paths (or if re-entered on the same thread),
    consult the in-memory `cached_role()` first and fall back to an explicit
    `HUSSH_POD_PLACEMENT_EPOCH` (> 0) without triggering recursive storage I/O.
    """
    from hushh_mcp.services.pod_role import (  # noqa: PLC0415
        PRIMARY_AT_ZERO,
        cached_role,
        signing_epoch,
    )

    raw_env_epoch = (os.getenv("HUSSH_POD_PLACEMENT_EPOCH") or "").strip()
    env_epoch = int(raw_env_epoch) if raw_env_epoch.isdigit() and int(raw_env_epoch) > 0 else None

    hit = cached_role()
    if hit is not None:
        if hit is PRIMARY_AT_ZERO:
            return env_epoch
        hit_ep = int(hit.epoch)
        return max(hit_ep, env_epoch) if env_epoch is not None else hit_ep

    if getattr(_SIGNING_IN_PROGRESS, "active", False) or path.startswith("/api/one/pod/custody/"):
        return env_epoch

    _SIGNING_IN_PROGRESS.active = True
    try:
        ep = signing_epoch()
        if isinstance(ep, int):
            return max(ep, env_epoch) if env_epoch is not None else ep
        return env_epoch
    finally:
        _SIGNING_IN_PROGRESS.active = False


def _signature_headers(
    aud: str, method: str, url: str, query_pairs: list[tuple[str, str]], body: bytes
) -> dict[str, str]:
    """This request's signature headers, or {} when the pod cannot sign it."""
    hushh_id = (os.getenv("HUSSH_ID") or "").strip()
    if not hushh_id:
        return {}
    try:
        from hushh_mcp.services.pod_request_signing import sign_pod_request  # noqa: PLC0415
        from hushh_mcp.services.pod_self_registration import pod_signing_key  # noqa: PLC0415

        path = urlsplit(url).path
        signed = sign_pod_request(
            pod_signing_key(),
            aud=aud,
            hushh_id=hushh_id,
            method=method,
            path=path,
            query_pairs=query_pairs,
            body=body,
            epoch=_resolve_request_signing_epoch(path),
        )
        return {str(k): str(v) for k, v in signed.items()}
    except Exception as exc:  # noqa: BLE001 - an unsignable request keeps the token path
        logger.warning("pod_hub_client.signing_unavailable %s", type(exc).__name__)
        return {}


class PodHubClient:
    """Authenticated GETs from a pod to the hub. Sync; callers use asyncio.to_thread."""

    def __init__(
        self,
        *,
        base_url: Optional[str] = None,
        timeout_seconds: float = 10.0,
        session: Any = None,
    ) -> None:
        # Normalised exactly like hub_base_url(): the base is both the URL prefix and
        # the signed audience, and a trailing slash would change both.
        self._base = ((base_url if base_url is not None else hub_base_url()) or "").rstrip("/")
        self._timeout = timeout_seconds
        self._using_default_session = session is None
        # Injectable for hermetic tests; never reaches the metadata server in unit tests.
        if session is not None:
            self._session = session
        elif (
            requests is _DEFAULT_REQUESTS_MODULE
            and requests.get is _DEFAULT_REQUESTS_GET
            and requests.post is _DEFAULT_REQUESTS_POST
        ):
            from hushh_mcp.services.pod_storage_transport import (
                shared_pod_storage_transport,
            )

            self._session = shared_pod_storage_transport()
        else:
            self._session = requests
        self._token: Optional[str] = None
        self._token_expiry: float = 0.0
        self._token_lock = threading.Lock()
        self._metadata_absent_until: float = 0.0
        self._metadata_failure: str = ""

    # -- identity ---------------------------------------------------------------

    def _identity_token(self) -> str:
        """A Google ID token for this pod, audience-bound to the hub.

        Audience binding matters: a token minted for the hub cannot be replayed against
        any other service, so a hub compromise cannot yield a credential usable elsewhere.
        """
        now = time.time()
        if self._token and now < self._token_expiry:
            return self._token
        with self._token_lock:
            now = time.time()
            if self._token and now < self._token_expiry:
                return self._token
            probe_timeout = min(float(self._timeout), _METADATA_PROBE_TIMEOUT_SECONDS)
            try:
                r = self._session.get(
                    _METADATA_IDENTITY_URL,
                    params={"audience": self._base, "format": "full"},
                    headers=_METADATA_HEADERS,
                    timeout=probe_timeout,
                )
            except Exception as exc:  # noqa: BLE001 - surface as a typed failure
                raise PodHubUnavailable(
                    f"metadata server unreachable: {type(exc).__name__}"
                ) from exc
            if getattr(r, "status_code", 0) != 200 or not (r.text or "").strip():
                raise PodHubUnavailable(
                    f"metadata identity failed: HTTP {getattr(r, 'status_code', 0)}"
                )
            self._token = r.text.strip()
            # Cloud Run identity tokens last ~1h; refresh early rather than parsing the JWT.
            self._token_expiry = now + 3600 - _TOKEN_REFRESH_SKEW_SECONDS
            return self._token

    def _google_identity_token(self) -> Optional[str]:
        """The Google ID token, or None when this pod has no metadata server to ask."""
        if _metadata_identity_disabled():
            self._metadata_failure = "metadata identity disabled"
            return None
        now = time.time()
        if now < self._metadata_absent_until:
            return None
        if self._using_default_session and _is_process_metadata_absent(now):
            return None
        try:
            return self._identity_token()
        except PodHubUnavailable as exc:
            absent_until = time.time() + _METADATA_ABSENT_RETRY_SECONDS
            self._metadata_absent_until = absent_until
            if self._using_default_session:
                _mark_process_metadata_absent(absent_until)
            self._metadata_failure = str(exc)
            return None

    # -- transport --------------------------------------------------------------

    def _identity_headers(
        self,
        method: str,
        url: str,
        *,
        query_pairs: Optional[list[tuple[str, str]]] = None,
        body: bytes = b"",
        extra: Optional[dict[str, str]] = None,
    ) -> dict[str, str]:
        """The ONE place a pod's identity is attached to a hub request."""
        merged = {
            POD_IDENTITY_HEADER: (os.getenv("HUSSH_ID") or "").strip(),
            POD_SPACE_HEADER: (os.getenv("HUSSH_SPACE_ID") or "").strip(),
        }
        token = self._google_identity_token()
        if token:
            merged["Authorization"] = f"Bearer {token}"
        signature = _signature_headers(self._base, method, url, list(query_pairs or []), body)
        if not token and not signature:
            raise PodHubUnavailable(self._metadata_failure or "pod has no identity to present")
        merged.update(signature)
        merged.update(extra or {})
        return merged

    def _url(self, path: str) -> str:
        if not self._base:
            raise PodHubUnavailable("HUSSH_HUB_BASE_URL is not set; the pod has no hub to read")
        return f"{self._base}{path if path.startswith('/') else '/' + path}"

    def get(
        self,
        path: str,
        *,
        params: Optional[dict[str, Any]] = None,
        headers: Optional[dict[str, str]] = None,
    ) -> Any:
        """GET ``path`` on the hub with the pod's identity attached.

        Returns the ``requests``-style response. Raises ``PodHubUnavailable`` when the
        hub cannot be reached at all -- callers must degrade deliberately rather than
        treat an outage as "no data", which would silently look like a missing record.
        """
        from hushh_mcp.services.pod_request_signing import (  # noqa: PLC0415
            query_pairs_from_params,
        )

        url = self._url(path)
        merged = self._identity_headers(
            "GET", url, query_pairs=query_pairs_from_params(params), extra=headers
        )
        try:
            return self._session.get(
                url, params=params or {}, headers=merged, timeout=self._timeout
            )
        except Exception as exc:  # noqa: BLE001
            raise PodHubUnavailable(f"hub unreachable: {type(exc).__name__}") from exc

    def post(
        self,
        path: str,
        *,
        json: Optional[dict[str, Any]] = None,
        headers: Optional[dict[str, str]] = None,
        allow_redirects: bool | None = None,
    ) -> Any:
        """POST ``path`` on the hub with the pod's identity attached.

        Same failure contract as :meth:`get`: an unreachable hub raises rather than
        returning something a caller could mistake for a rejection. The distinction
        matters more here than on a read -- "the hub refused this" and "the hub could
        not be asked" call for opposite responses, and only one of them is worth a retry.

        The body is serialised here, once, and those exact bytes are both signed and
        sent. Letting the transport re-serialise would sign one body and send another.
        """
        url = self._url(path)
        body = _json.dumps(
            json or {}, separators=(",", ":"), ensure_ascii=False, allow_nan=False
        ).encode("utf-8")
        merged = self._identity_headers(
            "POST",
            url,
            body=body,
            extra={"Content-Type": "application/json", **(headers or {})},
        )
        try:
            return self._session.post(
                url,
                data=body,
                headers=merged,
                timeout=self._timeout,
                **({"allow_redirects": allow_redirects} if allow_redirects is not None else {}),
            )
        except Exception as exc:  # noqa: BLE001
            raise PodHubUnavailable(f"hub unreachable: {type(exc).__name__}") from exc

    def market_screening(self, symbol: str) -> dict[str, Any] | None:
        """One ticker's public screening view (``GET /api/one/pod/market/screening``).

        The screening list lives in the hub database, which an agent cannot reach.
        Returns None when the hub has no view for the symbol; raises
        ``PodHubUnavailable`` when the hub cannot answer.
        """
        response = self.get("/api/one/pod/market/screening", params={"symbol": symbol})
        status = getattr(response, "status_code", 502)
        if status != 200:
            raise PodHubUnavailable(f"hub refused market screening status={status}")
        try:
            body = response.json()
        except Exception as exc:  # noqa: BLE001
            raise PodHubUnavailable("hub returned a non-JSON screening body") from exc
        view = body.get("screening") if isinstance(body, dict) else None
        return view if isinstance(view, dict) else None

    def read_specialist(
        self,
        name: str,
        scope_token: str,
        *,
        calendar_read: dict[str, Any] | None = None,
        marketplace_read: dict[str, Any] | None = None,
        email_read: dict[str, Any] | None = None,
        command_read: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Read a DB-backed specialist's state THROUGH the hub broker (the data door).

        This is the pod's egress to ``POST /api/one/pod/specialist/{name}/read``.
        The pod holds no database credential, so it hands the couriered per-turn
        scope token to the hub, which authenticates the pod, binds the scope to
        this pod's owner, runs the read on the owner's own project, and returns the
        fail-closed projection. Returns the ``state`` projection on success.

        Fails LOUD, never silent: an unreachable hub (from :meth:`post`) or any
        non-200 -- a revoked scope (403), an unknown door (404), a hub blip (5xx)
        -- raises ``PodHubUnavailable``. The caller degrades deliberately (the
        specialist reports runtime_unavailable, today's DB-wall behaviour); a
        swallowed failure that returned empty state would instead make the pod
        answer "you share with nobody" for a person who shares with many.
        """
        if not scope_token:
            raise PodHubUnavailable("no data-door scope token for this specialist")
        payload: dict[str, Any] = {"scopeToken": scope_token}
        if calendar_read is not None:
            payload["calendarRead"] = calendar_read
        if email_read is not None:
            payload["emailRead"] = email_read
        if marketplace_read is not None:
            payload["marketplaceRead"] = marketplace_read
        if command_read is not None:
            payload["commandRead"] = command_read
        response = self.post(f"/api/one/pod/specialist/{name}/read", json=payload)
        status = getattr(response, "status_code", 502)
        if status != 200:
            if name == "email" and email_read is not None and status == 409:
                from hushh_mcp.services.gmail_metadata_reader import (
                    MAIL_READ_ERROR_CODES,
                    GmailMetadataError,
                )

                try:
                    code = response.json()["detail"]["code"]
                except (ValueError, KeyError, TypeError):
                    code = None
                if isinstance(code, str) and code in MAIL_READ_ERROR_CODES:
                    raise GmailMetadataError(code)
            raise PodHubUnavailable(f"hub refused specialist read name={name} status={status}")
        try:
            body = response.json()
        except Exception as exc:  # noqa: BLE001
            raise PodHubUnavailable("hub returned a non-JSON specialist body") from exc
        state = body.get("state") if isinstance(body, dict) else None
        if not isinstance(state, dict):
            raise PodHubUnavailable("hub returned no specialist state")
        if calendar_read is not None:
            from datetime import datetime

            try:
                matches = (
                    name == "calendar" and state.get("operation") == calendar_read["operation"]
                )
                for requested, returned in (("start_at", "range_start"), ("end_at", "range_end")):
                    matches = matches and datetime.fromisoformat(
                        state[returned].replace("Z", "+00:00")
                    ) == datetime.fromisoformat(calendar_read[requested].replace("Z", "+00:00"))
                if not matches:
                    raise ValueError("calendar coverage mismatch")
            except (KeyError, TypeError, ValueError, AttributeError) as exc:
                raise PodHubUnavailable("hub did not confirm requested calendar coverage") from exc
        return state

    def get_custody_broker_key(self) -> dict[str, str]:
        """Fetch the Hub Custody Broker X25519 public key (`GET /api/one/pod/custody/broker-key`)."""
        response = self.get("/api/one/pod/custody/broker-key")
        status = getattr(response, "status_code", 502)
        if status != 200:
            raise PodHubUnavailable(f"hub refused custody broker key status={status}")
        try:
            body = response.json()
        except Exception as exc:  # noqa: BLE001
            raise PodHubUnavailable("hub returned non-JSON custody broker key") from exc
        if (
            not isinstance(body, dict)
            or not isinstance(body.get("brokerPublicKey"), str)
            or not isinstance(body.get("brokerKeyId"), str)
        ):
            raise PodHubUnavailable("hub returned malformed custody broker key")
        return {
            "brokerPublicKey": body["brokerPublicKey"],
            "brokerKeyId": body["brokerKeyId"],
            "wrappingAlg": str(body.get("wrappingAlg") or ""),
        }

    def mint_storage_prefix_token(
        self,
        *,
        ttl_seconds: int = 900,
        subprefix: Optional[str] = None,
        provider: Optional[str] = None,
    ) -> dict[str, Any]:
        """Mint a `pods/{hushh_id}/*` (or `workspaces/v1/<ws_id>` subprefix) storage capability."""
        req_json: dict[str, Any] = {"ttlSeconds": int(ttl_seconds)}
        if subprefix:
            req_json["subprefix"] = str(subprefix)
        if provider:
            req_json["provider"] = str(provider)
        response = self.post(
            "/api/one/pod/custody/storage-token",
            json=req_json,
        )
        status = getattr(response, "status_code", 502)
        if status != 200:
            raise PodHubUnavailable(f"hub refused storage capability status={status}")
        try:
            body = response.json()
        except Exception as exc:  # noqa: BLE001
            raise PodHubUnavailable("hub returned non-JSON storage capability") from exc
        if not isinstance(body, dict) or not isinstance(body.get("expiresInSeconds"), int):
            raise PodHubUnavailable("hub returned malformed storage capability")
        return body

    def mint_storage_prefix_bearer(self, *, ttl_seconds: int = 900) -> tuple[str, int]:
        """Return `(bearer_token, expires_in_seconds)` for `PrefixTokenObjectStore` refresh."""
        body = self.mint_storage_prefix_token(ttl_seconds=ttl_seconds)
        token = body.get("bearerToken")
        if not isinstance(token, str) or not token.strip():
            raise PodHubUnavailable("hub storage capability omitted bearerToken")
        return token.strip(), int(body["expiresInSeconds"])

    def broker_dek_envelope(
        self,
        *,
        operation: str,
        sealed_dek: Optional[str] = None,
        broker_key_id: Optional[str] = None,
        wrapped_dek: Optional[str] = None,
    ) -> dict[str, str]:
        """Wrap or unwrap a pod DEK via `POST /api/one/pod/custody/dek` (zero plaintext DEK)."""
        payload: dict[str, Any] = {"operation": operation}
        if sealed_dek is not None:
            payload["sealedDek"] = sealed_dek
        if broker_key_id is not None:
            payload["brokerKeyId"] = broker_key_id
        if wrapped_dek is not None:
            payload["wrappedDek"] = wrapped_dek
        response = self.post("/api/one/pod/custody/dek", json=payload)
        status = getattr(response, "status_code", 502)
        if status != 200:
            raise PodHubUnavailable(
                f"hub refused DEK custody operation={operation} status={status}"
            )
        try:
            body = response.json()
        except Exception as exc:  # noqa: BLE001
            raise PodHubUnavailable("hub returned non-JSON DEK custody body") from exc
        if not isinstance(body, dict) or not isinstance(body.get("sealedDek"), str):
            raise PodHubUnavailable("hub returned malformed DEK custody body")
        return {str(k): str(v) for k, v in body.items() if isinstance(v, str)}

    def broker_google_connector_token(
        self,
        *,
        service: str,
        action: str = "access_token",
        level: str = "read",
        account_id: str = "default",
        force_refresh: bool = False,
    ) -> dict[str, Any]:
        """Resolve short-lived Google grant/access-token for `hussh_pods` (zero refresh tokens)."""
        payload: dict[str, Any] = {
            "action": action,
            "service": service,
            "level": level,
            "accountId": account_id or "default",
            "forceRefresh": bool(force_refresh),
        }
        response = self.post("/api/one/google/pod-access-token", json=payload)
        status = getattr(response, "status_code", 502)
        if status != 200:
            try:
                err_body = response.json()
            except ValueError:
                err_body = None
            detail = err_body.get("detail") if isinstance(err_body, dict) else None
            code = detail.get("code") if isinstance(detail, dict) else None
            raise PodHubUnavailable(
                f"hub refused google connector token service={service} status={status}",
                reason_code=code if isinstance(code, str) else "",
            )
        try:
            body = response.json()
        except Exception as exc:  # noqa: BLE001
            raise PodHubUnavailable("hub returned non-JSON google connector body") from exc
        if not isinstance(body, dict) or not isinstance(body.get("status"), str):
            raise PodHubUnavailable("hub returned malformed google connector body")
        if action in {"grant", "access_token"}:
            state = body["status"]
            if state not in {"connected", "absent", "needs_reauth"}:
                raise PodHubUnavailable("hub returned an unknown Google grant state")
            if state == "connected":
                scopes = body.get("grantedScopes")
                if (
                    body.get("connected") is not True
                    or not all(
                        isinstance(body.get(k), str) and body[k].strip()
                        for k in ("credentialId", "accountSubject")
                    )
                    or type(body.get("generation")) is not int
                    or body["generation"] < 1
                    or not isinstance(scopes, list)
                    or not scopes
                    or not all(isinstance(scope, str) and scope.strip() for scope in scopes)
                ):
                    raise PodHubUnavailable("hub returned an invalid Google grant")
            elif body.get("connected") is True or body.get("accessToken"):
                raise PodHubUnavailable("hub returned conflicting Google grant state")
        return body


_SINGLETON_LOCK = threading.Lock()
_SINGLETON_CLIENTS: dict[tuple[str, float], PodHubClient] = {}


def get_pod_hub_client(
    *,
    base_url: Optional[str] = None,
    timeout_seconds: float = 10.0,
) -> PodHubClient:
    """Return a shared PodHubClient per (base_url, timeout) so metadata JWTs are reused."""
    normalized_base = ((base_url if base_url is not None else hub_base_url()) or "").rstrip("/")
    key = (normalized_base, float(timeout_seconds))
    # Bypass singleton cache if requests was monkeypatched in unit tests.
    using_default_requests = (
        requests is _DEFAULT_REQUESTS_MODULE
        and requests.get is _DEFAULT_REQUESTS_GET
        and requests.post is _DEFAULT_REQUESTS_POST
    )
    if not using_default_requests:
        return PodHubClient(base_url=base_url, timeout_seconds=timeout_seconds)
    with _SINGLETON_LOCK:
        cached = _SINGLETON_CLIENTS.get(key)
        if cached is not None and type(cached) is PodHubClient:
            return cached
        client = PodHubClient(base_url=base_url, timeout_seconds=timeout_seconds)
        _SINGLETON_CLIENTS[key] = client
        return client


def reset_pod_hub_client_cache() -> None:
    """Clear cached PodHubClient singletons (for tests or runtime reconfiguration)."""
    with _SINGLETON_LOCK:
        _SINGLETON_CLIENTS.clear()
