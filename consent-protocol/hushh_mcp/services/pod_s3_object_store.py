# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""S3 and prefix-scoped HTTPS bearer ObjectStore adapters for multi-cloud pods.

Implements the exact `ObjectStore` CAS contract (`ABSENT` -> `If-None-Match: *`,
`<ETag>` -> `If-Match: <ETag>`) required by `PodCommitLog`, `KeyCustodyPort`, and
pod crypto-erasure across:
- `S3ObjectStore` (`POD_STORAGE_S3_URI = s3://<bucket>[/<prefix>]`) for `user_aws`;
- `PrefixTokenObjectStore` (`POD_STORAGE_PREFIX_TOKEN_URL` +
  `POD_STORAGE_PREFIX_BEARER_TOKEN`) for zero-per-user-IAM-SA Hussh-hosted cells
  and Google Agent Compute Engine (`ace`) sandboxes.
"""

from __future__ import annotations

import base64
import json
import os
import re
import threading
import time
import urllib.parse
from collections import OrderedDict
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from typing import Any, Optional

from hushh_mcp.services.pod_commit_log import (
    object_key_is_within,
    object_key_segments,
    object_prefix_segments,
)
from hushh_mcp.services.pod_object_version import (
    ABSENT,
    ObjectVersion,
    run_write_to_completion,
)
from hushh_mcp.services.pod_storage_transport import (
    POD_STORAGE_POOL_MAXSIZE,
    run_pod_storage_io,
)

S3_URI_ENV = "POD_STORAGE_S3_URI"
FLOCI_ENDPOINT_URL_ENV = "FLOCI_ENDPOINT_URL"
PREFIX_TOKEN_URL_ENV = "POD_STORAGE_PREFIX_TOKEN_URL"  # noqa: S105 - env var name
PREFIX_BEARER_TOKEN_ENV = "POD_STORAGE_PREFIX_BEARER_TOKEN"  # noqa: S105 - env var name

_S3_BUCKET_RE = re.compile(r"^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$")
_ETAG_RE = re.compile(r'^"?[A-Za-z0-9._:-]{1,254}"?$')
_CONNECT_TIMEOUT_SECONDS = 3.0
_READ_TIMEOUT_SECONDS = 4.0
_BATCH_READ_TIMEOUT_SECONDS = 15.0
_PUT_READ_TIMEOUT_SECONDS = 10.0
_MAX_BATCH_GET_KEYS = 100
_TRANSIENT_RETRY_STATUSES = frozenset({502, 503, 504})
_TRANSIENT_RETRY_BACKOFF_SECONDS = 0.15
_FORBIDDEN_EMULATOR_ENVS = frozenset({"production", "prod", "uat", "staging"})
_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})
_IMMUTABLE_RECORD_BIN_RE = re.compile(r"^(?:.+/)?records/[0-9]{12}-[0-9a-f]{4,64}\.bin$")
_IMMUTABLE_RECORD_CACHE_MAX_ENTRIES = 512
_IMMUTABLE_RECORD_CACHE_MAX_BYTES = 16 * 1024 * 1024


class PodMultiCloudStorageError(RuntimeError):
    """Object store operation failed without confirming outcome."""


class PodMultiCloudStorageForbidden(PodMultiCloudStorageError):
    """Caller identity was refused (401/403/AccessDenied). Never treated as absence."""


def resolve_aws_boto3_client_kwargs(service_name: str) -> dict[str, Any]:
    """Resolve optional local Floci/AWS wire-emulator kwargs; fail closed in UAT/prod."""
    floci_url = (os.getenv(FLOCI_ENDPOINT_URL_ENV) or "").strip()
    aws_url = (os.getenv("AWS_ENDPOINT_URL") or "").strip()
    endpoint = floci_url or aws_url
    if not endpoint:
        return {}

    deploy_env = (
        (os.getenv("HUSHH_DEPLOY_ENV") or os.getenv("ENVIRONMENT") or os.getenv("APP_ENV") or "")
        .strip()
        .lower()
    )
    if deploy_env in _FORBIDDEN_EMULATOR_ENVS:
        raise PodMultiCloudStorageError(
            "custom AWS/Floci endpoint overrides are refused in UAT and production"
        )

    parsed = urllib.parse.urlsplit(endpoint)
    host = (parsed.hostname or "").strip().lower()
    if parsed.scheme == "http" and host not in _LOOPBACK_HOSTS:
        raise PodMultiCloudStorageError(
            "unencrypted HTTP AWS/Floci endpoints must bind strictly to loopback"
        )

    kwargs: dict[str, Any] = {"endpoint_url": endpoint}
    if host in _LOOPBACK_HOSTS:
        kwargs["region_name"] = (os.getenv("AWS_DEFAULT_REGION") or "us-east-1").strip()
        if floci_url and not (os.getenv("AWS_ACCESS_KEY_ID") or "").strip():
            kwargs["aws_access_key_id"] = "test"
            kwargs["aws_secret_access_key"] = "test"  # noqa: S105 - Floci loopback auth-less token
        if service_name == "s3":
            from botocore.config import Config  # type: ignore[import-not-found]  # noqa: PLC0415

            kwargs["config"] = Config(s3={"addressing_style": "path"})
    return kwargs


@dataclass(frozen=True)
class S3Location:
    bucket: str
    prefix: str


def parse_s3_uri(uri: str) -> S3Location:
    parsed = urllib.parse.urlsplit(str(uri or "").strip())
    bucket = (parsed.netloc or "").strip()
    if (
        parsed.scheme != "s3"
        or not _S3_BUCKET_RE.fullmatch(bucket)
        or ".." in bucket
        or parsed.query
        or parsed.fragment
    ):
        raise ValueError("POD_STORAGE_S3_URI must be a valid s3://<bucket>[/<prefix>] URI")
    prefix = "/".join(object_prefix_segments(parsed.path.strip("/")))
    return S3Location(bucket=bucket, prefix=prefix)


def _normalize_etag(raw: object) -> str:
    value = str(raw or "").strip()
    if not value or not _ETAG_RE.fullmatch(value):
        raise PodMultiCloudStorageError("pod storage version unverified")
    return value if value.startswith('"') else f'"{value}"'


class S3ObjectStore:
    """Conditional S3 object store (`IfNoneMatch='*'` / `IfMatch=<ETag>`)."""

    def __init__(self, s3_uri: str, *, s3_client: Any = None) -> None:
        self._location = parse_s3_uri(s3_uri)
        self._prefix_segments = tuple(s for s in self._location.prefix.split("/") if s)
        self._client = s3_client
        self._client_lock = threading.Lock()

    def _s3(self) -> Any:
        if self._client is not None:
            return self._client
        with self._client_lock:
            if self._client is not None:
                return self._client
            try:
                import boto3  # type: ignore[import-not-found]
                from botocore.config import Config  # type: ignore[import-not-found]
            except ImportError as exc:
                raise PodMultiCloudStorageError(
                    "boto3 is required for live S3 pod object storage"
                ) from exc
            kwargs = resolve_aws_boto3_client_kwargs("s3")
            client_config = Config(
                connect_timeout=_CONNECT_TIMEOUT_SECONDS,
                read_timeout=_READ_TIMEOUT_SECONDS,
                max_pool_connections=POD_STORAGE_POOL_MAXSIZE,
                retries={"max_attempts": 2, "mode": "standard"},
            )
            existing_config = kwargs.get("config")
            if existing_config is not None:
                client_config = client_config.merge(existing_config)
            kwargs["config"] = client_config
            self._client = boto3.client("s3", **kwargs)
            return self._client

    def _key(self, key: str) -> str:
        composed = "/".join(self._prefix_segments + object_key_segments(key))
        if not object_key_is_within(self._location.prefix, composed):
            raise ValueError("object key escapes the store prefix")
        return composed

    @staticmethod
    def _error_code(exc: BaseException) -> tuple[str, int]:
        response = getattr(exc, "response", None)
        if not isinstance(response, dict):
            return "", 0
        error = response.get("Error") or {}
        meta = response.get("ResponseMetadata") or {}
        return str(error.get("Code") or ""), int(meta.get("HTTPStatusCode") or 0)

    def get_with_generation_blocking(self, key: str) -> tuple[Optional[bytes], ObjectVersion]:
        full_key = self._key(key)
        client = self._s3()
        try:
            resp = client.get_object(Bucket=self._location.bucket, Key=full_key)
        except Exception as exc:  # noqa: BLE001
            code, status = self._error_code(exc)
            if status in {401, 403} or code in {"AccessDenied", "InvalidAccessKeyId"}:
                raise PodMultiCloudStorageForbidden("S3 refused this pod's identity") from None
            if status == 404 or code in {"NoSuchKey", "404"}:
                return None, ABSENT
            raise PodMultiCloudStorageError("S3 object read failed") from None
        body = resp["Body"].read()
        return bytes(body), _normalize_etag(resp.get("ETag"))

    def put_if_generation_blocking(
        self, key: str, data: bytes, expected: ObjectVersion
    ) -> Optional[ObjectVersion]:
        full_key = self._key(key)
        client = self._s3()
        kwargs: dict[str, Any] = {
            "Bucket": self._location.bucket,
            "Key": full_key,
            "Body": data,
            "ContentType": "application/octet-stream",
        }
        if expected == ABSENT:
            kwargs["IfNoneMatch"] = "*"
        elif isinstance(expected, str) and _ETAG_RE.fullmatch(expected):
            kwargs["IfMatch"] = expected
        else:
            raise ValueError("object version was not issued by this store")
        try:
            resp = client.put_object(**kwargs)
        except Exception as exc:  # noqa: BLE001
            code, status = self._error_code(exc)
            if status in {401, 403} or code in {"AccessDenied", "InvalidAccessKeyId"}:
                raise PodMultiCloudStorageForbidden("S3 refused this pod's identity") from None
            if status in {409, 412} or code in {
                "PreconditionFailed",
                "ConditionalRequestConflict",
            }:
                return None
            if expected != ABSENT and (status == 404 or code == "NoSuchKey"):
                return None
            raise PodMultiCloudStorageError("S3 conditional write unconfirmed") from None
        return _normalize_etag(resp.get("ETag"))

    def delete_blocking(self, key: str) -> bool:
        full_key = self._key(key)
        existing, _ = self.get_with_generation_blocking(key)
        if existing is None:
            return False
        client = self._s3()
        try:
            client.delete_object(Bucket=self._location.bucket, Key=full_key)
        except Exception as exc:  # noqa: BLE001
            code, status = self._error_code(exc)
            if status in {401, 403} or code == "AccessDenied":
                raise PodMultiCloudStorageForbidden("S3 refused this pod's identity") from None
            raise PodMultiCloudStorageError("S3 delete unconfirmed") from None
        return True

    async def get(self, key: str) -> Optional[bytes]:
        data, _ = await self.get_with_generation(key)
        return data

    async def get_with_generation(self, key: str) -> tuple[Optional[bytes], ObjectVersion]:
        return await run_pod_storage_io(self.get_with_generation_blocking, key)

    async def get_bounded_with_generation(
        self, key: str, *, max_bytes: int
    ) -> tuple[Optional[bytes], ObjectVersion]:
        data, version = await self.get_with_generation(key)
        if data is not None and len(data) > max_bytes:
            raise ValueError("pod object exceeds max_bytes")
        return data, version

    async def get_bounded(self, key: str, *, max_bytes: int) -> Optional[bytes]:
        data, _ = await self.get_bounded_with_generation(key, max_bytes=max_bytes)
        return data

    async def put(self, key: str, data: bytes) -> None:
        if await self.put_if_generation(key, data, ABSENT) is None:
            raise FileExistsError(f"record object already exists: {key}")

    async def put_if_generation(
        self, key: str, data: bytes, expected: ObjectVersion
    ) -> Optional[ObjectVersion]:
        return await run_write_to_completion(self.put_if_generation_blocking, key, data, expected)

    async def delete(self, key: str) -> bool:
        return await run_pod_storage_io(self.delete_blocking, key)

    def list_page_blocking(
        self, prefix: str, cursor: str = "", limit: int = 100
    ) -> tuple[list[str], str]:
        if not 1 <= limit <= 1000 or len(cursor) > 4096:
            raise ValueError("invalid page request")
        root = "/".join(self._prefix_segments + object_key_segments(prefix)) + "/"
        kwargs: dict[str, Any] = {
            "Bucket": self._location.bucket,
            "Prefix": root,
            "MaxKeys": limit,
        }
        if cursor:
            kwargs["ContinuationToken"] = cursor
        client = self._s3()
        try:
            resp = client.list_objects_v2(**kwargs)
        except Exception as exc:  # noqa: BLE001
            code, status = self._error_code(exc)
            if status in {401, 403} or code in {"AccessDenied", "InvalidAccessKeyId"}:
                raise PodMultiCloudStorageForbidden("S3 refused this pod's identity") from None
            if status == 404 or code == "NoSuchBucket":
                return [], ""
            raise PodMultiCloudStorageError("S3 listing failed") from None
        names: list[str] = []
        for entry in resp.get("Contents") or []:
            full_name = str(entry.get("Key") or "")
            if not full_name.startswith(root) or len(names) >= limit:
                raise PodMultiCloudStorageError("S3 listing escaped prefix or page bound")
            relative = (
                full_name[len(self._location.prefix) + 1 :] if self._location.prefix else full_name
            )
            object_key_segments(relative)
            names.append(relative)
        next_token = str(resp.get("NextContinuationToken") or "") if resp.get("IsTruncated") else ""
        return names, next_token

    async def list_page(
        self, prefix: str, cursor: str = "", limit: int = 100
    ) -> tuple[list[str], str]:
        return await run_pod_storage_io(self.list_page_blocking, prefix, cursor, limit)


_PROCESS_PREFIX_TOKEN_LOCK = threading.Lock()
_PROCESS_PREFIX_TOKEN_CACHE: dict[tuple[str, str, str, str], tuple[str, float]] = {}


class PrefixTokenObjectStore:
    """Prefix-scoped HTTPS bearer ObjectStore for zero-per-user-IAM-SA hosted cells / ACE.

    Supports both static bootstrap bearer tokens (`POD_STORAGE_PREFIX_BEARER_TOKEN`) and
    live 15-minute Hub Capability Broker token minting/refresh (`token_provider` or
    auto-wired `PodHubClient.mint_storage_prefix_token` when `HUSSH_HUB_BASE_URL` is set),
    proactively refreshing 60 seconds before expiry and retrying once on `401`/`403`.
    """

    _TOKEN_REFRESH_MARGIN_SECONDS = 60

    def __init__(
        self,
        prefix_url: str,
        *,
        bearer_token: Optional[str] = None,
        token_provider: Optional[Callable[[], tuple[str, int]]] = None,
        session: Any = None,
    ) -> None:
        from hushh_mcp.services.pod_emulator_endpoints import (  # noqa: PLC0415
            PodEmulatorEndpointError,
            allow_loopback_prefix_http,
            is_loopback_host,
        )

        try:
            allow_loopback_http = allow_loopback_prefix_http()
        except PodEmulatorEndpointError as exc:
            raise PodMultiCloudStorageError(str(exc)) from None

        parsed = urllib.parse.urlsplit(str(prefix_url or "").strip())
        host = (parsed.hostname or "").strip().lower()
        scheme_valid = parsed.scheme == "https" or (
            allow_loopback_http and parsed.scheme == "http" and is_loopback_host(host)
        )
        if (
            not scheme_valid
            or not host
            or parsed.username
            or parsed.password
            or parsed.query
            or parsed.fragment
        ):
            raise ValueError("POD_STORAGE_PREFIX_TOKEN_URL must be an https:// prefix URL")
        base_path = "/".join(object_prefix_segments(parsed.path.strip("/")))
        if not base_path:
            raise ValueError("POD_STORAGE_PREFIX_TOKEN_URL must name a non-root pod prefix")

        static_token = (
            bearer_token if bearer_token is not None else (os.getenv(PREFIX_BEARER_TOKEN_ENV) or "")
        ).strip()
        default_hub_url = ""
        if token_provider is None and bearer_token is None:
            from hushh_mcp.services.pod_hub_client import (  # noqa: PLC0415
                PodHubClient,
                hub_base_url,
            )

            resolved_hub_url = hub_base_url()
            if resolved_hub_url:
                default_hub_url = resolved_hub_url
                hub_client = PodHubClient()
                token_provider = lambda: hub_client.mint_storage_prefix_bearer()  # noqa: E731
        if not static_token and token_provider is None:
            raise ValueError(
                f"PrefixTokenObjectStore requires {PREFIX_BEARER_TOKEN_ENV} or HUSSH_HUB_BASE_URL"
            )

        self._origin = f"{parsed.scheme}://{parsed.netloc}"
        self._base_prefix = base_path
        self._prefix_segments = tuple(base_path.split("/"))
        self._token_provider = token_provider
        self._process_cache_key: Optional[tuple[str, str, str, str]] = (
            (
                default_hub_url,
                self._origin,
                self._base_prefix,
                (os.getenv("HUSSH_ID") or "").strip(),
            )
            if default_hub_url
            else None
        )
        self._token_lock = threading.Lock()
        self._token: Optional[str] = static_token or None
        self._token_expires_at: float = (
            float("inf") if static_token and token_provider is None else 0.0
        )
        if static_token and token_provider is not None:
            self._token_expires_at = time.monotonic() + 840.0
        if session is None:
            from hushh_mcp.services.pod_storage_transport import (
                shared_pod_storage_transport,
            )

            session = shared_pod_storage_transport()
        self._session = session
        self._immutable_cache_lock = threading.Lock()
        self._immutable_record_cache: OrderedDict[str, tuple[bytes, Optional[ObjectVersion]]] = (
            OrderedDict()
        )
        self._immutable_record_cache_bytes = 0

    @staticmethod
    def _is_immutable_record_key(key: str) -> bool:
        return bool(_IMMUTABLE_RECORD_BIN_RE.fullmatch(key))

    def clear_immutable_record_cache(self) -> None:
        with self._immutable_cache_lock:
            self._immutable_record_cache.clear()
            self._immutable_record_cache_bytes = 0

    def _get_cached_immutable_record(
        self, key: str
    ) -> Optional[tuple[bytes, Optional[ObjectVersion]]]:
        if not self._is_immutable_record_key(key):
            return None
        with self._immutable_cache_lock:
            hit = self._immutable_record_cache.get(key)
            if hit is not None:
                self._immutable_record_cache.move_to_end(key)
            return hit

    def _put_cached_immutable_record(
        self, key: str, data: bytes, version: Optional[ObjectVersion]
    ) -> None:
        if not self._is_immutable_record_key(key):
            return
        size = len(data)
        if size > _IMMUTABLE_RECORD_CACHE_MAX_BYTES // 4:
            return
        with self._immutable_cache_lock:
            existing = self._immutable_record_cache.pop(key, None)
            if existing is not None:
                self._immutable_record_cache_bytes = max(
                    0, self._immutable_record_cache_bytes - len(existing[0])
                )
                if version is None and existing[1] is not None:
                    version = existing[1]
            while self._immutable_record_cache and (
                len(self._immutable_record_cache) >= _IMMUTABLE_RECORD_CACHE_MAX_ENTRIES
                or self._immutable_record_cache_bytes + size > _IMMUTABLE_RECORD_CACHE_MAX_BYTES
            ):
                _, evicted = self._immutable_record_cache.popitem(last=False)
                self._immutable_record_cache_bytes = max(
                    0, self._immutable_record_cache_bytes - len(evicted[0])
                )
            self._immutable_record_cache[key] = (data, version)
            self._immutable_record_cache_bytes += size

    def _evict_cached_immutable_record(self, key: str) -> None:
        with self._immutable_cache_lock:
            existing = self._immutable_record_cache.pop(key, None)
            if existing is not None:
                self._immutable_record_cache_bytes = max(
                    0, self._immutable_record_cache_bytes - len(existing[0])
                )

    def _current_token(self) -> str:
        now = time.monotonic()
        with self._token_lock:
            if self._token is not None and now < self._token_expires_at:
                return self._token
            if self._token_provider is None and self._token is not None:
                return self._token
            self._token = None
            self._token_expires_at = 0.0
        if self._process_cache_key is not None:
            with _PROCESS_PREFIX_TOKEN_LOCK:
                hit = _PROCESS_PREFIX_TOKEN_CACHE.get(self._process_cache_key)
                if hit is not None and now < hit[1]:
                    return hit[0]
        if self._token_provider is None:
            raise PodMultiCloudStorageForbidden("prefix object store bearer token unavailable")
        fresh_token: Any = None
        ttl_seconds: Any = 0
        for attempt in range(2):
            try:
                fresh_token, ttl_seconds = self._token_provider()
                break
            except Exception:  # noqa: BLE001
                if attempt == 0:
                    time.sleep(_TRANSIENT_RETRY_BACKOFF_SECONDS)
                    continue
                raise PodMultiCloudStorageError("hub storage token broker unreachable") from None
        cleaned = str(fresh_token or "").strip()
        if not cleaned or len(cleaned) > 16384:
            raise PodMultiCloudStorageError("hub storage token broker returned invalid token")
        usable = max(1, int(ttl_seconds) - self._TOKEN_REFRESH_MARGIN_SECONDS)
        expires_at = time.monotonic() + usable
        with self._token_lock:
            self._token = cleaned
            self._token_expires_at = expires_at
        if self._process_cache_key is not None:
            with _PROCESS_PREFIX_TOKEN_LOCK:
                _PROCESS_PREFIX_TOKEN_CACHE[self._process_cache_key] = (cleaned, expires_at)
        return cleaned

    def _invalidate_token(self) -> None:
        if self._token_provider is None:
            return
        with self._token_lock:
            self._token = None
            self._token_expires_at = 0.0
        if self._process_cache_key is not None:
            with _PROCESS_PREFIX_TOKEN_LOCK:
                _PROCESS_PREFIX_TOKEN_CACHE.pop(self._process_cache_key, None)

    def _url(self, key: str) -> str:
        composed = "/".join(self._prefix_segments + object_key_segments(key))
        if not object_key_is_within(self._base_prefix, composed):
            raise ValueError("object key escapes the pod prefix")
        quoted = urllib.parse.quote(composed, safe="/")
        return f"{self._origin}/{quoted}"

    def _request(
        self,
        method: str,
        url: str,
        extra: dict[str, str],
        *,
        read_timeout: Optional[float] = None,
        retry_transient: Optional[bool] = None,
        **kwargs: Any,
    ) -> Any:
        effective_read_timeout = (
            read_timeout
            if read_timeout is not None
            else (_PUT_READ_TIMEOUT_SECONDS if method == "put" else _READ_TIMEOUT_SECONDS)
        )
        request_timeout = (_CONNECT_TIMEOUT_SECONDS, effective_read_timeout)
        should_retry = (method == "get") if retry_transient is None else bool(retry_transient)
        max_attempts = 2 if should_retry else 1

        def send_once() -> Any:
            for attempt in range(1, max_attempts + 1):
                headers = {"Authorization": f"Bearer {self._current_token()}", **extra}
                try:
                    resp = getattr(self._session, method)(
                        url,
                        headers=headers,
                        timeout=request_timeout,
                        allow_redirects=False,
                        **kwargs,
                    )
                except Exception:  # noqa: BLE001
                    if attempt < max_attempts:
                        time.sleep(_TRANSIENT_RETRY_BACKOFF_SECONDS)
                        continue
                    raise PodMultiCloudStorageError("prefix object store unreachable") from None
                if (
                    getattr(resp, "status_code", 0) in _TRANSIENT_RETRY_STATUSES
                    and attempt < max_attempts
                ):
                    resp.close()
                    time.sleep(_TRANSIENT_RETRY_BACKOFF_SECONDS)
                    continue
                return resp
            raise PodMultiCloudStorageError("prefix object store unreachable")

        response = send_once()
        if getattr(response, "status_code", 0) in {401, 403} and self._token_provider is not None:
            response.close()
            self._invalidate_token()
            response = send_once()
        if getattr(response, "status_code", 0) in {401, 403}:
            response.close()
            self.clear_immutable_record_cache()
            raise PodMultiCloudStorageForbidden("prefix object store refused bearer token")
        return response

    def get_with_generation_blocking(self, key: str) -> tuple[Optional[bytes], ObjectVersion]:
        cached = self._get_cached_immutable_record(key)
        if cached is not None and cached[1] is not None:
            return cached[0], cached[1]
        response = self._request("get", self._url(key), {})
        try:
            status = getattr(response, "status_code", 0)
            if status == 404:
                return None, ABSENT
            if status != 200:
                raise PodMultiCloudStorageError("prefix object store read failed")
            headers = getattr(response, "headers", None) or {}
            etag = next(
                (v for k, v in headers.items() if isinstance(k, str) and k.lower() == "etag"),
                None,
            )
            payload = bytes(response.content)
            version = _normalize_etag(etag)
            self._put_cached_immutable_record(key, payload, version)
            return payload, version
        finally:
            response.close()

    def put_if_generation_blocking(
        self, key: str, data: bytes, expected: ObjectVersion
    ) -> Optional[ObjectVersion]:
        if expected == ABSENT:
            cond = {"If-None-Match": "*"}
        elif isinstance(expected, str) and _ETAG_RE.fullmatch(expected):
            cond = {"If-Match": expected}
        else:
            raise ValueError("object version was not issued by this store")
        response = self._request(
            "put",
            self._url(key),
            {"Content-Type": "application/octet-stream", **cond},
            data=data,
        )
        try:
            status = getattr(response, "status_code", 0)
            if status in {200, 201}:
                headers = getattr(response, "headers", None) or {}
                etag = next(
                    (v for k, v in headers.items() if isinstance(k, str) and k.lower() == "etag"),
                    None,
                )
                return _normalize_etag(etag)
            if status in {409, 412} or (expected != ABSENT and status == 404):
                return None
            raise PodMultiCloudStorageError("prefix object store write unconfirmed")
        finally:
            response.close()

    def delete_blocking(self, key: str) -> bool:
        self._evict_cached_immutable_record(key)
        response = self._request("delete", self._url(key), {})
        try:
            status = getattr(response, "status_code", 0)
            if status in {200, 202, 204}:
                return True
            if status == 404:
                return False
            raise PodMultiCloudStorageError("prefix object store delete unconfirmed")
        finally:
            response.close()

    async def get(self, key: str) -> Optional[bytes]:
        cached = self._get_cached_immutable_record(key)
        if cached is not None:
            return cached[0]
        data, _ = await self.get_with_generation(key)
        return data

    async def get_with_generation(self, key: str) -> tuple[Optional[bytes], ObjectVersion]:
        return await run_pod_storage_io(self.get_with_generation_blocking, key)

    async def get_bounded_with_generation(
        self, key: str, *, max_bytes: int
    ) -> tuple[Optional[bytes], ObjectVersion]:
        data, version = await self.get_with_generation(key)
        if data is not None and len(data) > max_bytes:
            raise ValueError("pod object exceeds max_bytes")
        return data, version

    async def get_bounded(self, key: str, *, max_bytes: int) -> Optional[bytes]:
        data, _ = await self.get_bounded_with_generation(key, max_bytes=max_bytes)
        return data

    async def put(self, key: str, data: bytes) -> None:
        if await self.put_if_generation(key, data, ABSENT) is None:
            raise FileExistsError(f"record object already exists: {key}")

    async def put_if_generation(
        self, key: str, data: bytes, expected: ObjectVersion
    ) -> Optional[ObjectVersion]:
        return await run_write_to_completion(self.put_if_generation_blocking, key, data, expected)

    async def delete(self, key: str) -> bool:
        return await run_pod_storage_io(self.delete_blocking, key)

    def list_page_blocking(
        self, prefix: str, cursor: str = "", limit: int = 100
    ) -> tuple[list[str], str]:
        if not 1 <= limit <= 1000 or len(cursor) > 4096:
            raise ValueError("invalid page request")
        url = self._url(prefix)
        response = self._request(
            "get",
            url,
            {},
            params={"list": "1", "cursor": cursor, "limit": str(limit)},
        )
        try:
            status = getattr(response, "status_code", 0)
            if status == 404:
                return [], ""
            if status != 200:
                raise PodMultiCloudStorageError("prefix object store listing failed")
            payload = response.json()
            if not isinstance(payload, dict):
                raise PodMultiCloudStorageError("prefix object store listing malformed")
            root_rel = "/".join(object_key_segments(prefix)) + "/"
            names: list[str] = []
            for raw_item in payload.get("items") or []:
                rel = str(raw_item or "")
                if not rel.startswith(root_rel) or len(names) >= limit:
                    raise PodMultiCloudStorageError("prefix listing escaped prefix or page bound")
                object_key_segments(rel)
                names.append(rel)
            next_cursor = str(payload.get("cursor") or "")
            if len(next_cursor) > 4096:
                raise PodMultiCloudStorageError("prefix listing cursor invalid")
            return names, next_cursor
        finally:
            response.close()

    async def list_page(
        self, prefix: str, cursor: str = "", limit: int = 100
    ) -> tuple[list[str], str]:
        return await run_pod_storage_io(self.list_page_blocking, prefix, cursor, limit)

    def get_many_blocking(
        self, keys: Sequence[str], *, prefix: str = "records"
    ) -> dict[str, Optional[bytes]]:
        if not 1 <= len(keys) <= _MAX_BATCH_GET_KEYS:
            raise ValueError("invalid batch get request")
        root_rel = "/".join(object_key_segments(prefix)) + "/"
        validated: list[str] = []
        seen: set[str] = set()
        for key in keys:
            normalized = "/".join(object_key_segments(key))
            if normalized != key or not normalized.startswith(root_rel):
                raise ValueError("batch key escapes target prefix")
            self._url(normalized)
            if normalized not in seen:
                seen.add(normalized)
                validated.append(normalized)
        out: dict[str, Optional[bytes]] = {}
        to_fetch: list[str] = []
        for normalized in validated:
            cached = self._get_cached_immutable_record(normalized)
            if cached is not None:
                out[normalized] = cached[0]
            else:
                to_fetch.append(normalized)
        if not to_fetch:
            return out
        response = self._request(
            "post",
            self._url(prefix),
            {"Content-Type": "application/json"},
            read_timeout=_BATCH_READ_TIMEOUT_SECONDS,
            retry_transient=True,
            params={"batch": "get"},
            data=json.dumps({"keys": to_fetch}).encode("utf-8"),
        )
        try:
            status = getattr(response, "status_code", 0)
            if status in {404, 405, 501}:
                raise NotImplementedError("prefix storage gateway batch get unsupported")
            if status != 200:
                raise PodMultiCloudStorageError("prefix object store batch read failed")
            payload = response.json()
            if not isinstance(payload, dict):
                raise PodMultiCloudStorageError("prefix object store batch read malformed")
            raw_items = payload.get("items")
            raw_missing = payload.get("missing") or []
            if not isinstance(raw_items, dict) or not isinstance(raw_missing, list):
                raise PodMultiCloudStorageError("prefix object store batch read malformed")
            for rel, encoded in raw_items.items():
                if not isinstance(rel, str) or rel not in seen or not isinstance(encoded, str):
                    raise PodMultiCloudStorageError("prefix batch response returned unexpected key")
                try:
                    decoded = base64.b64decode(encoded, validate=True)
                except Exception:  # noqa: BLE001
                    raise PodMultiCloudStorageError(
                        "prefix batch response payload invalid"
                    ) from None
                out[rel] = decoded
                self._put_cached_immutable_record(rel, decoded, None)
            for rel in raw_missing:
                if not isinstance(rel, str) or rel not in seen:
                    raise PodMultiCloudStorageError("prefix batch missing list invalid")
                out.setdefault(rel, None)
            return out
        finally:
            response.close()

    async def get_many(
        self, keys: Sequence[str], *, prefix: str = "records"
    ) -> dict[str, Optional[bytes]]:
        return await run_pod_storage_io(self.get_many_blocking, keys, prefix=prefix)
