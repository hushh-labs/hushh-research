"""The pod's system of record: an encrypted, hash-chained commit log in object storage.

Cloud Run's local filesystem is ephemeral. Encrypted object storage holds the
recovery record; the SQLite working store is rebuilt from that record. An object
adapter must preserve conditional writes and owner isolation.

Wire shape:

    {prefix}head.json                     the POINTER: {"seq": N, "key": ..., "sha": ...}
    {prefix}records/000000000042-ab12.bin one sealed RECORD, immutable once written

* **Atomicity** is the object store's conditional write. Advancing the log is a
  compare-and-swap on the pointer's opaque version (`ifGenerationMatch` on GCS,
  `If-Match` on Azure Blob, a locked generation file locally). Two writers both write record
  objects; exactly one wins the pointer swap; the loser's record is an orphan
  the chain never references, and the loser retries. This IS the
  ``expected_content_revision`` idea, enforced by the platform, identically on
  every target.
* **Confidentiality**: every record is sealed with AES-256-GCM under the pod's
  log key before it leaves the process. The store holds ciphertext only.
* **Integrity**: records carry a SHA-256 chain (each record binds its
  predecessor's hash). Replay verifies the chain and REFUSES a tampered or
  truncated log rather than loading it -- a storage provider that alters
  history produces a loud failure, not silent corruption.

The log key arrives from the pod's mounted secret material
(``HUSSH_POD_LOG_KEY``), which on BYOC lives in the USER'S project. There is no
fallback key: an unset key is a refusal, because "encrypted with something" is
not a property anyone can reason about.
"""

from __future__ import annotations

import asyncio
import base64
import contextlib
import hashlib
import hmac
import json
import os
import re
import secrets
import tempfile
import threading
import time
import urllib.parse
from collections import OrderedDict, deque
from collections.abc import Callable
from pathlib import Path
from typing import Any, Optional, Protocol

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from hushh_mcp.services.pod_log_replay import (
    PodLogConflict as PodLogConflict,
)
from hushh_mcp.services.pod_log_replay import (
    PodLogCursor as PodLogCursor,
)
from hushh_mcp.services.pod_log_replay import (
    PodLogTampered as PodLogTampered,
)

try:
    import fcntl
except ImportError:  # pragma: no cover - Windows dev hosts lack POSIX fcntl
    fcntl = None  # type: ignore[assignment]
from hushh_mcp.services.pod_log_fold import forget as forget_log_folds
from hushh_mcp.services.pod_log_fold import stop_first_folds
from hushh_mcp.services.pod_log_replay import (
    replay_chain,
)
from hushh_mcp.services.pod_object_version import (
    ABSENT,
    ObjectVersion,
    decimal_generation,
    decimal_version,
    run_write_to_completion,
)
from hushh_mcp.services.pod_storage_transport import run_pod_storage_io
from hushh_mcp.services.pod_workload_identity import google_metadata_access_endpoint
from hushh_mcp.services.sandbox_timing import pod_phase

try:
    import fcntl
except ImportError:  # pragma: no cover - Windows local dev/test fallback
    fcntl = None  # type: ignore[assignment]

POD_LOG_KEY_ENV = "HUSSH_POD_LOG_KEY"

_NONCE_LEN = 12
_KEY_LEN = 32


class PodLogFenced(RuntimeError):
    """Ordinary access to this log has been irreversibly closed for erasure."""


def log_key_from_env() -> bytes:
    material = (os.getenv(POD_LOG_KEY_ENV) or "").strip()
    if not material:
        raise RuntimeError(
            f"{POD_LOG_KEY_ENV} is not set -- the commit log never runs with a guessed key"
        )
    for decoder in (base64.b64decode, base64.urlsafe_b64decode):
        try:
            raw = decoder(material + "=" * (-len(material) % 4))
        except Exception:  # noqa: BLE001 - try the next encoding
            continue
        if len(raw) == _KEY_LEN:
            return raw
    raise RuntimeError(f"{POD_LOG_KEY_ENV} must be a base64 raw 32-byte key")


# --- the store contract ---------------------------------------------------------------


class ObjectStore(Protocol):
    """The minimum object-store surface the log needs, on every platform.

    Versions are opaque tokens (:mod:`pod_object_version`): ``ABSENT`` for an
    object that does not exist, otherwise exactly what the store stated.
    """

    async def get(self, key: str) -> Optional[bytes]: ...

    async def get_with_generation(self, key: str) -> tuple[Optional[bytes], ObjectVersion]: ...

    async def get_bounded_with_generation(
        self, key: str, *, max_bytes: int
    ) -> tuple[Optional[bytes], ObjectVersion]: ...

    async def put(self, key: str, data: bytes) -> None:
        """Write-once: refuses to overwrite an existing object."""
        ...

    async def put_if_generation(
        self, key: str, data: bytes, expected: ObjectVersion
    ) -> Optional[ObjectVersion]:
        """Compare-and-swap: write only if the object's version is ``expected``
        (``ABSENT`` = must not exist). Returns the new version, or None on a lost race."""
        ...

    async def delete(self, key: str) -> bool:
        """True if removed, False if already absent; a refusal raises, never reads absent."""
        ...


# --- the shared key validator ---------------------------------------------------------

# How many times a key is percent-decoded before the validator gives up on it.
# Four is far past any real stack; a key still encoded after four rounds is
# refused rather than passed on as "probably fine".
_PERCENT_DECODE_ROUNDS = 4


def _refuse_unsafe_text(text: str) -> tuple[str, ...]:
    """The literal checks, run on one spelling of a key. Returns its segments."""
    if not text:
        raise ValueError("object key is empty")
    if text.startswith("/"):
        raise ValueError("object key must be relative")
    if "\\" in text:
        raise ValueError("object key contains a backslash")
    if any(ord(character) < 32 or ord(character) == 127 for character in text):
        raise ValueError("object key contains a control character")
    segments = tuple(text.split("/"))
    if any(segment in ("", ".", "..") for segment in segments):
        raise ValueError("object key has an empty or traversing segment")
    return segments


def object_key_segments(key: str) -> tuple[str, ...]:
    """Validate one object key and return its path segments.

    Every store shares this. It rejects the shapes that let a key address
    something other than what the caller named: absolute paths, backslashes,
    control characters, empty segments, and ``.`` or ``..`` traversal.

    It judges EVERY percent-decoding of the key, not only the literal text.
    The threat model is a file manager built on this class, and a file manager
    takes keys over HTTP, where some layer routinely decodes once more than
    this one did. ``a/%2e%2e/b`` is traversal written in a second alphabet, and
    a validator that only reads the first alphabet is a validator an attacker
    chooses the spelling for.

    Nothing owner-supplied reaches a key today. A file manager would be the
    first caller that does, and validation added after the first caller is
    validation added after the first mistake.
    """
    if not isinstance(key, str):
        raise ValueError("object key is empty")
    segments = _refuse_unsafe_text(key)
    decoded = key
    for _ in range(_PERCENT_DECODE_ROUNDS):
        try:
            once = urllib.parse.unquote(decoded, errors="strict")
        except UnicodeDecodeError:
            raise ValueError("object key has an undecodable escape") from None
        if once == decoded:
            return segments
        decoded = once
        _refuse_unsafe_text(decoded)
    raise ValueError("object key is still percent-encoded after decoding")


def object_prefix_segments(prefix: str) -> tuple[str, ...]:
    """Validate a store prefix and return its segments. Empty means no prefix."""
    trimmed = (prefix or "").strip("/")
    return object_key_segments(trimmed) if trimmed else ()


def _landing_segments(path: str) -> Optional[tuple[str, ...]]:
    """Where a slash-separated path LANDS, with ``.`` and ``..`` applied.

    None when it climbs above its own root, which no prefix can contain.
    """
    landed: list[str] = []
    for segment in path.split("/"):
        if segment in ("", "."):
            continue
        if segment == "..":
            if not landed:
                return None
            landed.pop()
            continue
        landed.append(segment)
    return tuple(landed)


def object_key_is_within(prefix: str, key: str) -> bool:
    """Whole-segment confinement: does ``key`` LAND strictly inside ``prefix``?

    The comparison is segment by segment, never a bare string prefix. A string
    prefix check would let a prefix of ``pods/abc`` admit ``pods/abcdef/head.json``
    because the text happens to start the same way. That is the exact shape of
    CVE-2025-53110, where allowing one directory also allowed every sibling whose
    name merely began with it.

    This is a real second layer, not a re-run of :func:`object_key_segments`: it
    applies ``.`` and ``..`` itself and decides on where the key lands, so
    relaxing the validator (a file manager wanting relative navigation is the
    plausible way that happens) cannot silently un-protect confinement. It is
    total by design and never raises: a key that cannot be resolved, or that
    climbs above the root, is simply not within anything.
    """
    landed = _landing_segments(key if isinstance(key, str) else "")
    root = _landing_segments(prefix if isinstance(prefix, str) else "")
    if landed is None or root is None:
        return False
    return len(landed) > len(root) and landed[: len(root)] == root


class LocalObjectStore:
    """Single-machine object store with locked reads and recoverable file-pair CAS.

    The existing bytes and integer .gen layout remains readable. A transient redo
    journal makes interrupted pair updates recoverable; it carries the same bytes
    supplied by the caller, which already owns encryption. All cooperating writers
    and readers must use this implementation. This is not a distributed fence.
    """

    _JOURNAL = ".pending-write.json"

    def __init__(self, root: str, *, durable_sync: bool = True) -> None:
        self._root = Path(root)
        self._durable_sync = durable_sync
        self._ensure_directory(self._root)

    def _sync_directory(self, directory: Path) -> None:
        if os.name == "nt" or not self._durable_sync:
            return
        descriptor = os.open(directory, os.O_RDONLY)
        try:
            os.fsync(descriptor)
        finally:
            os.close(descriptor)

    def _ensure_directory(self, directory: Path) -> None:
        missing = []
        parent = directory
        while not parent.exists():
            missing.append(parent)
            parent = parent.parent
        for child in reversed(missing):
            child.mkdir(exist_ok=True)
            self._sync_directory(child.parent)

    def _path(self, key: str) -> Path:
        path = self._root.joinpath(*object_key_segments(key)).resolve()
        if self._root.resolve() not in path.parents:
            raise ValueError("object key escapes the store root")
        if path in {self._root.resolve() / ".lock", self._root.resolve() / self._JOURNAL}:
            raise ValueError("object key is reserved by the store")
        if path.name.endswith(".gen") or path.name.startswith(".object-write-"):
            raise ValueError("object key is reserved by the store")
        self._ensure_directory(path.parent)
        return path

    def _atomic_write(self, path: Path, data: bytes) -> None:
        descriptor, temporary = tempfile.mkstemp(prefix=".object-write-", dir=path.parent)
        temporary_path = Path(temporary)
        try:
            with os.fdopen(descriptor, "wb") as handle:
                handle.write(data)
                handle.flush()
                if self._durable_sync:
                    os.fsync(handle.fileno())
            os.replace(temporary_path, path)
            self._sync_directory(path.parent)
        finally:
            temporary_path.unlink(missing_ok=True)

    @staticmethod
    def _read_pair(path: Path, max_bytes: int | None = None) -> tuple[Optional[bytes], int]:
        generation_path = path.with_suffix(path.suffix + ".gen")
        if not path.exists():
            if generation_path.exists():
                raise PodLogTampered("object generation exists without content")
            return None, 0
        try:
            generation = int(generation_path.read_text()) if generation_path.exists() else 1
        except (ValueError, OSError):
            raise PodLogTampered("object generation is unreadable") from None
        if generation < 1:
            raise PodLogTampered("object generation is invalid")
        if max_bytes is not None:
            from hushh_mcp.services.pod_bounded_object import read_local_bounded

            return read_local_bounded(path, max_bytes=max_bytes), generation
        return path.read_bytes(), generation

    def _recover_pending_write(self) -> None:
        journal = self._root / self._JOURNAL
        if not journal.exists():
            return
        try:
            record = json.loads(journal.read_bytes())
            if not isinstance(record, dict) or record.get("version") != 1:
                raise ValueError("unsupported journal")
            key, expected, generation = record["key"], record["expected"], record["generation"]
            if not isinstance(key, str) or type(expected) is not int or type(generation) is not int:
                raise ValueError("invalid journal identity")
            if expected < 0 or generation != expected + 1:
                raise ValueError("invalid journal generation")
            data = base64.b64decode(record["data"], validate=True)
            if hashlib.sha256(data).hexdigest() != record["new_sha256"]:
                raise ValueError("invalid journal content")
            old_digest = record["old_sha256"]
            if expected == 0:
                if old_digest is not None:
                    raise ValueError("invalid absent-object digest")
            elif not isinstance(old_digest, str) or len(old_digest) != 64:
                raise ValueError("invalid old digest")
            path = self._path(key)
            current, current_generation = self._read_pair(path)
            current_digest = hashlib.sha256(current).hexdigest() if current is not None else None
            # Content is replaced before its generation. Accept only the old pair,
            # that specific interrupted pair, or the completed new pair.
            old_or_interrupted = current_generation == expected and current_digest in {
                old_digest,
                record["new_sha256"],
            }
            # A newly created object without .gen has legacy generation 1.
            new_pair = current_generation == generation and current_digest == record["new_sha256"]
            if not (old_or_interrupted or new_pair):
                raise ValueError("journal does not match current object")
        except Exception:  # noqa: BLE001 - preserve corrupt journal and do not expose object bytes
            raise PodLogTampered("pending object write cannot be safely recovered") from None
        self._atomic_write(path, data)
        self._atomic_write(path.with_suffix(path.suffix + ".gen"), str(generation).encode())
        journal.unlink()
        self._sync_directory(self._root)

    @contextlib.contextmanager
    def _lock(self):
        lock_path = self._root / ".lock"
        with open(lock_path, "a", encoding="utf-8") as handle:  # noqa: PTH123
            if fcntl is not None:
                fcntl.flock(handle, fcntl.LOCK_EX)
            try:
                self._recover_pending_write()
                yield
            finally:
                if fcntl is not None:
                    fcntl.flock(handle, fcntl.LOCK_UN)

    async def get(self, key: str) -> Optional[bytes]:
        data, _ = await self.get_with_generation(key)
        return data

    async def get_bounded(self, key: str, *, max_bytes: int) -> bytes | None:
        from hushh_mcp.services.pod_bounded_object import read_local_bounded

        with self._lock():
            return read_local_bounded(self._path(key), max_bytes=max_bytes)

    def get_with_generation_blocking(self, key: str) -> tuple[Optional[bytes], ObjectVersion]:
        with self._lock():
            data, generation = self._read_pair(self._path(key))
        return data, decimal_version(generation)

    async def get_with_generation(self, key: str) -> tuple[Optional[bytes], ObjectVersion]:
        return self.get_with_generation_blocking(key)

    async def get_bounded_with_generation(
        self, key: str, *, max_bytes: int
    ) -> tuple[Optional[bytes], ObjectVersion]:
        with self._lock():
            data, generation = self._read_pair(self._path(key), max_bytes)
        return data, decimal_version(generation)

    def _commit_pair(self, key: str, data: bytes, current: Optional[bytes], generation: int) -> int:
        record = {
            "version": 1,
            "key": key,
            "expected": generation,
            "generation": generation + 1,
            "old_sha256": hashlib.sha256(current).hexdigest() if current is not None else None,
            "new_sha256": hashlib.sha256(data).hexdigest(),
            "data": base64.b64encode(data).decode("ascii"),
        }
        self._atomic_write(self._root / self._JOURNAL, json.dumps(record).encode())
        self._recover_pending_write()
        return generation + 1

    async def put(self, key: str, data: bytes) -> None:
        with self._lock():
            current, generation = self._read_pair(self._path(key))
            if generation:
                raise FileExistsError(f"record object already exists: {key}")
            self._commit_pair(key, data, current, generation)

    def put_if_generation_blocking(
        self, key: str, data: bytes, expected: ObjectVersion
    ) -> Optional[ObjectVersion]:
        wanted = decimal_generation(expected)
        with self._lock():
            current, generation = self._read_pair(self._path(key))
            if generation != wanted:
                return None
            return decimal_version(self._commit_pair(key, data, current, generation))

    async def put_if_generation(
        self, key: str, data: bytes, expected: ObjectVersion
    ) -> Optional[ObjectVersion]:
        return self.put_if_generation_blocking(key, data, expected)

    async def delete(self, key: str) -> bool:
        with self._lock():
            path = self._path(key)
            existed = path.exists()
            # Generation first: content without it reads as a legacy object, never tampered.
            path.with_suffix(path.suffix + ".gen").unlink(missing_ok=True)
            path.unlink(missing_ok=True)
            self._sync_directory(path.parent)
        return existed


class GcsObjectStore:
    """GCS over its JSON API, keyless: the pod's own identity token, no SDK.

    ``ifGenerationMatch`` is the whole point -- the compare-and-swap the log's
    atomicity rides on is enforced by GCS itself, not by this client.

    COST, stated exactly, because an earlier telling of it was too generous.
    A WARM read is one object round trip: the media response states the
    generation of the very bytes it returned. A COLD read is two, because the
    first call on a fresh store also mints the access credential.

    Credentials belong to each store instance. Startup may reuse that store;
    request-owned resolvers retain their own custody boundary. HTTP connections
    are pooled per store and worker, with no response or information cache.
    """

    # Stop reusing a minted credential this long before the issuer says it dies,
    # so a request that starts inside the window still completes with a live one.
    _TOKEN_REFRESH_MARGIN_SECONDS = 60

    # Statuses that mean "this credential is not accepted", whatever the cache
    # believes about its remaining life.
    _CREDENTIAL_REFUSED = (401, 403)
    # GCS enforces a 1-mutation/second per-object rate limit (429) on hot pointers
    # such as head.json and hot.md.enc; retrying with ifGenerationMatch preserves CAS.
    _WRITE_RETRYABLE_STATUSES = (429, 500, 502, 503)
    _WRITE_RETRY_BACKOFF_SECONDS = (0.25, 0.55, 1.1)

    def __init__(
        self,
        bucket: str,
        prefix: str = "",
        *,
        session: Any = None,
        token_provider: Optional[Callable[[], tuple[str, int]]] = None,
    ) -> None:
        if not bucket:
            raise ValueError("a bucket is required")
        from hushh_mcp.services.pod_emulator_endpoints import resolve_gcp_storage_origin

        self._storage_origin, self._is_emulator = resolve_gcp_storage_origin()
        self._bucket = bucket
        self._prefix_segments = object_prefix_segments(prefix)
        self._prefix = "/".join(self._prefix_segments)
        self._token_provider = token_provider
        # The credential is minted per store instance, not per HTTP call. Reads
        # run on worker threads, so the cache is guarded -- but only the cache:
        # the mint itself deliberately runs OUTSIDE the lock (see _token).
        self._token_lock = threading.Lock()
        self._token_value: Optional[str] = None
        self._token_expires_at = 0.0
        # Learned once per instance: whether media responses on this egress
        # path actually carry x-goog-generation. A gateway that strips it
        # strips it for every object, so paying the probe (and its discarded
        # body) on every read would be paying for the same answer repeatedly.
        self._media_states_generation = True
        if session is None:
            from hushh_mcp.services.pod_storage_transport import PodStorageTransport

            session = PodStorageTransport()
        self._session = session

    def _object_api_url(self, quoted_key: str) -> str:
        return f"{self._storage_origin}/storage/v1/b/{self._bucket}/o/{quoted_key}"

    def _upload_api_url(self) -> str:
        return f"{self._storage_origin}/upload/storage/v1/b/{self._bucket}/o"

    @staticmethod
    def _generation_value(value: Any) -> int:
        if (
            not isinstance(value, str)
            or not 1 <= len(value) <= 20
            or not value.isascii()
            or not value.isdigit()
            or int(value) <= 0
        ):
            raise RuntimeError("pod storage generation unverified")
        return int(value)

    @classmethod
    def _generation(cls, body: Any) -> int:
        return cls._generation_value(body.get("generation") if isinstance(body, dict) else None)

    @staticmethod
    def _header(response: Any, name: str) -> Optional[str]:
        """One response header, matched case-insensitively, or None."""
        headers = getattr(response, "headers", None)
        if not hasattr(headers, "items"):
            return None
        wanted = name.lower()
        for header, value in headers.items():
            if isinstance(header, str) and header.lower() == wanted:
                return value if isinstance(value, str) else None
        return None

    @classmethod
    def _stated_generation(cls, response: Any) -> Optional[int]:
        """The generation this response states, or None when it states none usable.

        A MISSING ``x-goog-generation`` and a MALFORMED one are the same fact:
        this response cannot prove which version it carries. Both take the same
        pinned fallback, which re-derives the generation authoritatively from
        the metadata endpoint. Hard-failing the malformed case would fail closed
        for no benefit -- the recovery is exactly as trustworthy either way, and
        refusing it would let one normalizing egress proxy take the pod's
        storage down.
        """
        stated = cls._header(response, "x-goog-generation")
        if stated is None:
            return None
        try:
            return cls._generation_value(stated)
        except RuntimeError:
            return None

    def _key(self, key: str) -> str:
        """Compose the stored object name, confined to this store's prefix."""
        composed = "/".join(self._prefix_segments + object_key_segments(key))
        # Second layer, independent of the validator above: object_key_is_within
        # resolves traversal itself and decides on where the key LANDS, so this
        # still refuses an escape if object_key_segments is ever relaxed.
        if not object_key_is_within(self._prefix, composed):
            raise ValueError("object key escapes the store prefix")
        return composed

    @staticmethod
    def _token_lifetime(body: Any) -> int:
        """Seconds the issuer says this credential is good for; 0 when unstated."""
        value = body.get("expires_in") if isinstance(body, dict) else None
        if type(value) is not int or value <= 0:
            return 0
        return value

    def _cached_token(self) -> Optional[str]:
        """The cached credential while it is still inside its window, else None."""
        with self._token_lock:
            if self._token_value is not None and time.monotonic() < self._token_expires_at:
                return self._token_value
            # Never serve a credential past its window.
            self._token_value, self._token_expires_at = None, 0.0
            return None

    def _forget_token(self) -> None:
        """Drop the cached credential so the next call mints a fresh one."""
        with self._token_lock:
            self._token_value, self._token_expires_at = None, 0.0

    def _mint_token(self) -> tuple[str, int]:
        """One metadata round trip: the credential and the seconds it is usable."""
        if self._token_provider is not None:
            token, ttl = self._token_provider()
            if not isinstance(token, str) or not token.strip() or len(token) > 16384:
                raise RuntimeError("pod storage credential unavailable")
            return token, max(0, int(ttl) - self._TOKEN_REFRESH_MARGIN_SECONDS)
        if self._is_emulator and not (os.getenv("GCE_METADATA_HOST") or "").strip():
            return "floci-gcp-emulator-token", 3600 - self._TOKEN_REFRESH_MARGIN_SECONDS
        response = self._session.get(
            google_metadata_access_endpoint(),  # refuses on Azure, before any request
            headers={"Metadata-Flavor": "Google"},
            timeout=10,
            allow_redirects=False,
        )
        if response.status_code != 200:
            raise RuntimeError("pod storage credential unavailable")
        body = response.json()
        token = body.get("access_token") if isinstance(body, dict) else None
        if not isinstance(token, str) or not token.strip() or len(token) > 16384:
            raise RuntimeError("pod storage credential unavailable")
        return token, self._token_lifetime(body) - self._TOKEN_REFRESH_MARGIN_SECONDS

    def _token(self) -> str:
        """The pod's own access credential, reused until its stated expiry nears.

        Minting was once per HTTP call, and a single object read made two of
        them. On a scale-to-zero pod that round trip is the latency the owner
        waits on, and it bought nothing: the credential does not change between
        the two calls of one read.

        THE LOCK GUARDS THE CACHE, NOT THE MINT. Holding it across the metadata
        call would turn N concurrent storage operations into N SEQUENTIAL
        10-second timeouts whenever the metadata server is unresponsive, where
        the uncached code failed all N in parallel -- a caching optimisation
        that converts a slow dependency into an availability outage. The cost
        of minting outside the lock is a thundering herd of redundant mints on
        a cold start; the cost of minting inside it is the pod hanging. A
        failed mint also leaves the cache exactly as it found it, so a live
        cached credential is never thrown away by an unrelated refresh.
        """
        cached = self._cached_token()
        if cached is not None:
            return cached
        token, usable = self._mint_token()
        if usable > 0:
            with self._token_lock:
                self._token_value, self._token_expires_at = token, time.monotonic() + usable
        return token

    def _headers(self) -> dict[str, str]:
        return {"Authorization": f"Bearer {self._token()}"}

    def _authorized(self, send: Callable[[dict[str, str]], Any]) -> Any:
        """Send one authorized request, re-minting ONCE if the credential is refused.

        Before the credential was cached, every call minted fresh, so a
        credential that died mid-life self-healed on the very next call.
        Caching would otherwise keep re-presenting the same dead bearer for the
        rest of its window (up to ``expires_in`` minus the margin). One retry,
        never a loop: if the fresh credential is refused too, the refusal is
        real and the caller must see it. Every request this wraps is safe to
        repeat -- reads are reads, and the write carries ``ifGenerationMatch``,
        which a refused attempt cannot have consumed.
        """
        response = send(self._headers())
        if getattr(response, "status_code", 0) in self._CREDENTIAL_REFUSED:
            close = getattr(response, "close", None)
            if callable(close):
                close()
            self._forget_token()
            response = send(self._headers())
        return response

    def _object_get(self, url: str, params: dict[str, str], timeout: int) -> Any:
        return self._authorized(
            lambda headers: self._session.get(
                url,
                params=params,
                headers=headers,
                timeout=timeout,
                allow_redirects=False,
            )
        )

    async def get(self, key: str) -> Optional[bytes]:
        data, _ = await self.get_with_generation(key)
        return data

    def get_with_generation_blocking(self, key: str) -> tuple[Optional[bytes], ObjectVersion]:
        data, generation = self._get_with_generation(key)
        return data, decimal_version(generation)

    async def get_with_generation(self, key: str) -> tuple[Optional[bytes], ObjectVersion]:
        return await run_pod_storage_io(self.get_with_generation_blocking, key)

    async def get_bounded_with_generation(
        self, key: str, *, max_bytes: int
    ) -> tuple[Optional[bytes], ObjectVersion]:
        from hushh_mcp.services.pod_bounded_object import read_gcs_bounded_version

        url = self._object_api_url(urllib.parse.quote(self._key(key), safe=""))
        return await run_pod_storage_io(
            read_gcs_bounded_version,
            self._session,
            self._authorized,
            url,
            max_bytes,
            self._stated_generation,
        )

    async def get_bounded(self, key: str, *, max_bytes: int) -> bytes | None:
        from hushh_mcp.services.pod_bounded_object import read_gcs_bounded

        url = self._object_api_url(urllib.parse.quote(self._key(key), safe=""))
        return await run_pod_storage_io(
            read_gcs_bounded, self._session, self._authorized, url, max_bytes
        )

    def _get_with_generation(self, key: str) -> tuple[Optional[bytes], int]:
        quoted = urllib.parse.quote(self._key(key), safe="")
        url = self._object_api_url(quoted)
        if not self._media_states_generation:
            # This egress path already proved it strips the header. Probing it
            # again would download the whole body only to discard it.
            return self._get_pinned(url)
        from hushh_mcp.services.pod_bounded_object import read_stated_gcs_media

        data, generation = read_stated_gcs_media(
            self._object_get(url, {"alt": "media"}, 60), self._stated_generation
        )
        if generation is not None:
            return data, generation
        # This path strips generation headers; use the existing pinned read.
        self._media_states_generation = False
        return self._get_pinned(url)

    def _get_pinned(self, url: str) -> tuple[Optional[bytes], int]:
        """Metadata first, then the media pinned to that exact generation."""
        meta = self._object_get(url, {"fields": "generation"}, 30)
        if getattr(meta, "status_code", 0) == 404:
            return None, 0
        if meta.status_code != 200:
            raise RuntimeError("pod storage metadata unavailable")
        generation = self._generation(meta.json())
        media = self._object_get(url, {"alt": "media", "generation": str(generation)}, 60)
        if media.status_code != 200:
            raise RuntimeError("pod storage content unavailable")
        return media.content, generation

    async def put(self, key: str, data: bytes) -> None:
        # Records are immutable: ifGenerationMatch=0 means "must not exist yet".
        created = await self.put_if_generation(key, data, ABSENT)
        if created is None:
            raise FileExistsError(f"record object already exists: {key}")

    def put_if_generation_blocking(
        self, key: str, data: bytes, expected: ObjectVersion
    ) -> Optional[ObjectVersion]:
        return self._put_if_generation(key, data, decimal_generation(expected))

    async def put_if_generation(
        self, key: str, data: bytes, expected: ObjectVersion
    ) -> Optional[ObjectVersion]:
        return await run_write_to_completion(self.put_if_generation_blocking, key, data, expected)

    def _put_if_generation(self, key: str, data: bytes, expected: int) -> Optional[ObjectVersion]:
        name = self._key(key)
        max_attempts = len(self._WRITE_RETRY_BACKOFF_SECONDS) + 1
        response: Any = None
        for attempt in range(max_attempts):
            response = self._authorized(
                lambda headers: self._session.post(
                    self._upload_api_url(),
                    params={
                        "uploadType": "media",
                        "name": name,
                        "ifGenerationMatch": str(expected),
                    },
                    headers={**headers, "Content-Type": "application/octet-stream"},
                    data=data,
                    timeout=60,
                    allow_redirects=False,
                )
            )
            status = getattr(response, "status_code", 0)
            if status == 412:
                return None  # lost the race; the caller retries from a fresh pointer
            if status in (200, 201):
                return decimal_version(self._generation(response.json()))
            if status in self._WRITE_RETRYABLE_STATUSES and attempt + 1 < max_attempts:
                close = getattr(response, "close", None)
                if callable(close):
                    close()
                time.sleep(self._WRITE_RETRY_BACKOFF_SECONDS[attempt])
                continue
            break
        raise RuntimeError("pod storage write unconfirmed")

    async def delete(self, key: str) -> bool:
        quoted = urllib.parse.quote(self._key(key), safe="")
        url = self._object_api_url(quoted)
        response = await run_pod_storage_io(
            self._authorized,
            lambda headers: self._session.delete(
                url, headers=headers, timeout=60, allow_redirects=False
            ),
        )
        status = getattr(response, "status_code", 0)
        if status not in (204, 404):  # a refused delete (403) is never "already gone"
            raise RuntimeError("pod storage delete unconfirmed")
        return status == 204

    async def list_page(
        self, prefix: str, cursor: str = "", limit: int = 100
    ) -> tuple[list[str], str]:
        if not 1 <= limit <= 1000 or len(cursor) > 4096:
            raise ValueError("invalid page request")
        root = self._key(prefix) + "/"
        params: dict[str, str] = {
            "prefix": root,
            "maxResults": str(limit),
            "fields": "items(name),nextPageToken",
        }
        if cursor:
            params["pageToken"] = cursor

        def _list_blocking() -> tuple[list[str], str]:
            response = self._object_get(
                f"{self._storage_origin}/storage/v1/b/{self._bucket}/o",
                params,
                30,
            )
            try:
                status = getattr(response, "status_code", 0)
                if status == 404:
                    return [], ""
                if status != 200:
                    raise RuntimeError("pod storage listing unavailable")
                body = response.json()
                if not isinstance(body, dict):
                    raise RuntimeError("pod storage listing malformed")
                names: list[str] = []
                for entry in body.get("items") or []:
                    name = str((entry or {}).get("name") or "")
                    if not name.startswith(root) or len(names) >= limit:
                        raise RuntimeError("pod storage listing escaped prefix or page bound")
                    relative = name[len(self._prefix) + 1 :] if self._prefix else name
                    object_key_segments(relative)
                    names.append(relative)
                return names, str(body.get("nextPageToken") or "")
            finally:
                close = getattr(response, "close", None)
                if callable(close):
                    close()

        return await run_pod_storage_io(_list_blocking)


# --- the log --------------------------------------------------------------------------


def _canonical(record: dict[str, Any]) -> bytes:
    return json.dumps(record, sort_keys=True, separators=(",", ":")).encode("utf-8")


def _record_sha(seq: int, kind: str, payload: Any, prev_sha: Optional[str]) -> str:
    body = _canonical({"seq": seq, "kind": kind, "payload": payload, "prev_sha": prev_sha})
    return hashlib.sha256(body).hexdigest()


_REMOTE_STORE_TYPE_NAMES = frozenset(
    {
        "GcsObjectStore",
        "PrefixTokenObjectStore",
        "S3ObjectStore",
        "AzureBlobObjectStore",
        "FilesGcsStore",
        "FilesPrefixStore",
        "FilesAzureStore",
    }
)
_REMOTE_OPEN_LEASE_SECONDS = 2.0
# How long a head read by a fold may anchor the append computed from that fold.
# Kept short so an erasure fence still meets at most one late sealed upload.
_SEEN_HEAD_SECONDS = 0.5
_RECORD_BLOB_CACHE_MAX_ENTRIES = 512
_RECORD_BLOB_CACHE_MAX_BYTES = 16 * 1024 * 1024
_RECORD_KEY_SEQ_RE = re.compile(r"^records/([0-9]{12})-[0-9a-f]{4,64}\.bin$")
_PREFETCH_MIN_GAP = 16
_PREFETCH_CONCURRENCY = 24
_PREFETCH_LOOKAHEAD = 128
_PREFETCH_BATCH_SIZE = 100
_PREFETCH_BATCH_CONCURRENCY = 3
_PREFETCH_SKIPPED = object()
# A long history is thousands of reads; one that stalls must not discard the rest.
_HISTORY_READ_RETRY_SECONDS = (0.25, 1.0)


def _is_remote_object_store(store: Any) -> bool:
    return type(store).__name__ in _REMOTE_STORE_TYPE_NAMES


_SHARED_READ_RETAIN_BYTES = 32 * 1024 * 1024
_SHARED_READ_MAX_ENTRIES = 512
_SHARED_READ_OMITTED = object()


class _SharedRecordReads:
    """Bounded LRU cache + singleflight for immutable sealed record blobs.

    Only ciphertext bytes for create-only ``records/*.bin`` objects are retained
    across history walks, within a bounded byte and entry budget. Every walk still
    unseals, orders, hashes and anchors its own chain, then rechecks the erasure
    fence. ``clear()`` drops all cached bytes on any tamper, delete, or fence.
    """

    def __init__(
        self,
        retain_bytes: int = _SHARED_READ_RETAIN_BYTES,
        max_entries: int = _SHARED_READ_MAX_ENTRIES,
        *,
        retain_across_walks: bool = False,
    ) -> None:
        self._tasks: dict[str, asyncio.Future[Any]] = {}
        self._waiters: dict[str, int] = {}
        self._recent: OrderedDict[str, Optional[bytes]] = OrderedDict()
        self._recent_bytes = 0
        self._retain = retain_bytes
        self._max_entries = max(1, int(max_entries))
        self._retain_across_walks = bool(retain_across_walks)
        self._walks = 0

    def begin(self) -> None:
        self._walks += 1

    def end(self) -> None:
        self._walks = max(0, self._walks - 1)
        if self._walks == 0:
            if not self._retain_across_walks:
                self.clear()
                return
            # Drop any negative (None) entries when walks finish, but retain
            # immutable content-addressed records/*.bin ciphertext blobs in the LRU.
            for key in [
                k for k, v in self._recent.items() if v is None or not _RECORD_KEY_SEQ_RE.match(k)
            ]:
                evicted = self._recent.pop(key, None)
                self._recent_bytes = max(0, self._recent_bytes - len(evicted or b""))

    def clear(self) -> None:
        self._recent.clear()
        self._recent_bytes = 0

    def _keep(self, key: str, value: Optional[bytes]) -> None:
        if key in self._recent:
            self._recent.move_to_end(key)
            return
        if self._walks <= 0 and (
            not self._retain_across_walks or value is None or not _RECORD_KEY_SEQ_RE.match(key)
        ):
            return
        size = len(value or b"")
        if size > self._retain:
            return
        while self._recent and (
            self._recent_bytes + size > self._retain or len(self._recent) >= self._max_entries
        ):
            _, evicted = self._recent.popitem(last=False)
            self._recent_bytes = max(0, self._recent_bytes - len(evicted or b""))
        self._recent[key] = value
        self._recent_bytes += size

    def _settle(self, key: str, task: asyncio.Future[Any]) -> None:
        if self._tasks.get(key) is task:
            del self._tasks[key]
        if task.cancelled() or task.exception() is not None:
            return
        value = task.result()
        if value is not _SHARED_READ_OMITTED:
            self._keep(key, value)

    def _task_for(self, key: str, start: Callable[[], Any]) -> asyncio.Future[Any]:
        loop = asyncio.get_running_loop()
        task = self._tasks.get(key)
        if task is None or task.get_loop() is not loop:
            task = asyncio.ensure_future(start())
            self._tasks[key] = task
            task.add_done_callback(lambda done, k=key: self._settle(k, done))
        return task

    async def _join(self, key: str, task: asyncio.Future[Any], restart: Callable[[], Any]) -> Any:
        self._waiters[key] = self._waiters.get(key, 0) + 1
        try:
            return await asyncio.shield(task)
        except asyncio.CancelledError:
            current = asyncio.current_task()
            if task.cancelled() and current is not None and not current.cancelling():
                # The last other walk stopped this read; this walk reads on its own.
                return await restart()
            # Stop the download only when no other walk still needs it.
            if not task.done() and self._waiters.get(key, 0) <= 1:
                task.cancel()
            raise
        finally:
            remaining = self._waiters.get(key, 0) - 1
            if remaining > 0:
                self._waiters[key] = remaining
            else:
                self._waiters.pop(key, None)

    async def get(self, key: str, fetch: Callable[[str], Any]) -> Optional[bytes]:
        if key in self._recent:
            self._recent.move_to_end(key)
            return self._recent[key]
        return await self._join(key, self._task_for(key, lambda: fetch(key)), lambda: fetch(key))

    async def get_many(
        self, keys: list[str], fetch_many: Callable[[list[str]], Any]
    ) -> dict[str, Optional[bytes]]:
        """Bulk read; keys another walk is already reading join that read instead."""
        out: dict[str, Optional[bytes]] = {}
        joined: dict[str, asyncio.Future[Any]] = {}
        missing: list[str] = []
        for key in keys:
            if key in self._recent:
                out[key] = self._recent[key]
            elif key in self._tasks and self._tasks[key].get_loop() is asyncio.get_running_loop():
                joined[key] = self._tasks[key]
            else:
                missing.append(key)
        if missing:
            batch = asyncio.ensure_future(fetch_many(list(missing)))

            async def pick(target: str) -> Any:
                result = await asyncio.shield(batch)
                if not isinstance(result, dict):
                    raise TypeError("bulk record read returned no mapping")
                return result.get(target, _SHARED_READ_OMITTED)

            for key in missing:
                joined[key] = self._task_for(key, lambda k=key: pick(k))

        async def alone(target: str) -> Any:
            result = await fetch_many([target])
            if not isinstance(result, dict):
                raise TypeError("bulk record read returned no mapping")
            return result.get(target, _SHARED_READ_OMITTED)

        for key, task in joined.items():
            value = await self._join(key, task, lambda k=key: alone(k))
            if value is not _SHARED_READ_OMITTED:
                out[key] = value
        return out


class _ReplayFlight:
    """One shared full-history walk and the callers currently awaiting it."""

    __slots__ = ("task", "waiters")

    def __init__(self, task: asyncio.Task[Any]) -> None:
        self.task = task
        self.waiters = 0


class PodCommitLog:
    """Append-only, sealed, chained. The pod's one durable truth."""

    HEAD = "head.json"

    def __init__(
        self,
        store: ObjectStore,
        seal_key: bytes,
        *,
        max_retries: int = 8,
        owner_id: Optional[str] = None,
        open_lease_seconds: Optional[float] = None,
        cache_immutable_records: Optional[bool] = None,
    ) -> None:
        if len(seal_key) != _KEY_LEN:
            raise ValueError("the log key must be exactly 32 bytes")
        self._store = store
        self._aead = AESGCM(seal_key)
        self._live_resumption_subkey = hmac.new(
            seal_key, b"hussh-pod-commit-log-live-resumption-v1", hashlib.sha256
        ).digest()
        self._memory_fence_subkey = hmac.new(
            seal_key, b"hussh-pod-commit-log-memory-fence-v1", hashlib.sha256
        ).digest()
        self._max_retries = max_retries
        self._owner_id = owner_id
        remote = _is_remote_object_store(store)
        self._open_lease_seconds = (
            float(open_lease_seconds)
            if open_lease_seconds is not None
            else (_REMOTE_OPEN_LEASE_SECONDS if remote else 0.0)
        )
        self._cache_immutable_records = (
            bool(cache_immutable_records) if cache_immutable_records is not None else remote
        )
        self._open_verified_at: Optional[float] = None
        # The head a fold just read: (observed at, head, object version).
        self._seen_head: Optional[tuple[float, dict[str, Any], ObjectVersion]] = None
        self._blob_cache: OrderedDict[str, bytes] = OrderedDict()
        self._blob_cache_bytes = 0
        self._shared_reads = _SharedRecordReads(retain_across_walks=self._cache_immutable_records)
        # At most one full replay runs per log; concurrent callers join it.
        self._replay_flight: Optional[_ReplayFlight] = None
        # Bumped whenever read caches are invalidated (tamper, fence), so derived
        # projections keyed to this log restart from a full verified fold.
        self._read_epoch = 0

    @property
    def object_store(self) -> ObjectStore:
        """Encrypted object store backing this commit log."""
        return self._store

    @property
    def live_resumption_subkey(self) -> bytes:
        """Domain-separated 32-byte subkey for authority-bound Live session resumption."""
        return self._live_resumption_subkey

    @property
    def memory_fence_subkey(self) -> bytes:
        """Domain-separated 32-byte subkey for the fingerprints of deleted memory."""
        return self._memory_fence_subkey

    @property
    def read_epoch(self) -> int:
        """Changes whenever read caches are invalidated; derived caches must restart."""
        return self._read_epoch

    def _invalidate_read_caches(self) -> None:
        self._open_verified_at = None
        self._seen_head = None
        self._blob_cache.clear()
        self._blob_cache_bytes = 0
        self._shared_reads.clear()
        clear_store_cache = getattr(self._store, "clear_immutable_record_cache", None)
        if callable(clear_store_cache):
            clear_store_cache()
        self._read_epoch += 1
        # Later callers start a fresh walk; current waiters keep their own outcome.
        self._replay_flight = None
        # Decrypted status folds must not outlive a fence or a tamper refusal.
        forget_log_folds(self)

    def release_read_caches(self) -> None:
        """Drop cached bytes and folded values when this process is done with the log."""
        stop_first_folds(self)
        self._invalidate_read_caches()

    def _record_open_verified(self) -> None:
        if self._open_lease_seconds > 0.0:
            self._open_verified_at = time.monotonic()

    def _take_seen_head(
        self, expected_seq: int | None
    ) -> Optional[tuple[dict[str, Any], ObjectVersion]]:
        """The head the caller's own fold just read, once; otherwise read it again.

        The head write is a compare-and-swap on that exact object version, so a
        competing commit or an erasure fence still refuses the append.
        """
        seen, self._seen_head = self._seen_head, None
        if seen is None or expected_seq is None:
            return None
        observed_at, head, version = seen
        if head["seq"] != expected_seq or time.monotonic() - observed_at >= _SEEN_HEAD_SECONDS:
            return None
        return head, version

    def _cache_sealed_blob(self, key: str, blob: bytes) -> None:
        if not self._cache_immutable_records:
            return
        size = len(blob)
        if size > _RECORD_BLOB_CACHE_MAX_BYTES // 4:
            return
        existing = self._blob_cache.pop(key, None)
        if existing is not None:
            self._blob_cache_bytes -= len(existing)
        while self._blob_cache and (
            len(self._blob_cache) >= _RECORD_BLOB_CACHE_MAX_ENTRIES
            or self._blob_cache_bytes + size > _RECORD_BLOB_CACHE_MAX_BYTES
        ):
            _, evicted = self._blob_cache.popitem(last=False)
            self._blob_cache_bytes -= len(evicted)
        self._blob_cache[key] = blob
        self._blob_cache_bytes += size

    def _get_cached_blob(self, key: str) -> Optional[bytes]:
        if not self._cache_immutable_records:
            return None
        blob = self._blob_cache.get(key)
        if blob is not None:
            self._blob_cache.move_to_end(key)
        return blob

    # -- sealing ----------------------------------------------------------------------

    def _seal(self, record: dict[str, Any]) -> bytes:
        nonce = secrets.token_bytes(_NONCE_LEN)
        return nonce + self._aead.encrypt(nonce, _canonical(record), None)

    def _unseal(self, blob: bytes) -> dict[str, Any]:
        try:
            plaintext = self._aead.decrypt(blob[:_NONCE_LEN], blob[_NONCE_LEN:], None)
            record = json.loads(plaintext)
            if not isinstance(record, dict):
                raise ValueError("record shape")
            return record
        except Exception:
            raise PodLogTampered("a log record failed authenticated decryption") from None

    def _read_head(self, head_bytes: Optional[bytes]) -> Optional[dict[str, Any]]:
        if head_bytes is None:
            return None
        if self._read_fence(head_bytes) is not None:
            self._invalidate_read_caches()
            raise PodLogFenced("the log is closed for erasure")
        try:
            head = json.loads(head_bytes)
            if not isinstance(head, dict):
                raise ValueError("shape")
            seq, key, digest = head.get("seq"), head.get("key"), head.get("sha")
            if type(seq) is not int or seq < 1:
                raise ValueError("sequence")
            if (
                not isinstance(key, str)
                or not key.startswith("records/")
                or any(part in ("", ".", "..") for part in key.split("/"))
                or "\\" in key
                or any(ord(character) < 32 or ord(character) == 127 for character in key)
            ):
                raise ValueError("record key")
            if (
                not isinstance(digest, str)
                or len(digest) != 64
                or any(character not in "0123456789abcdef" for character in digest)
            ):
                raise ValueError("digest")
            return head
        except (ValueError, TypeError, UnicodeError) as exc:
            self._invalidate_read_caches()
            raise PodLogTampered("the log head is malformed") from exc

    def _read_fence(self, raw: bytes) -> Optional[dict[str, Any]]:
        """Authenticate the lifecycle marker; never expose its owner or prior head."""
        from hushh_mcp.services.pod_log_inventory import read_erasure_fence

        return read_erasure_fence(
            raw,
            unseal=self._unseal,
            valid_identity=self._valid_identity,
            configured_owner=self._owner_id,
            read_head=self._read_head,
            canonical=_canonical,
        )

    @staticmethod
    def _valid_identity(value: Any) -> bool:
        return (
            isinstance(value, str)
            and 0 < len(value) <= 256
            and value == value.strip()
            and not any(ord(char) < 32 or ord(char) == 127 for char in value)
        )

    async def require_open(self, *, force: bool = False) -> None:
        """Check ordinary read admission; this does not drain in-flight work."""
        if (
            not force
            and self._open_lease_seconds > 0.0
            and self._open_verified_at is not None
            and (time.monotonic() - self._open_verified_at) < self._open_lease_seconds
        ):
            return
        raw, _ = await self._store.get_with_generation(self.HEAD)
        self._read_head(raw)
        self._record_open_verified()

    async def require_fenced(self, *, owner_id: str, attempt_id: str) -> None:
        """Verify an existing authenticated fence without exposing prior history."""
        await self._verified_fence(owner_id=owner_id, attempt_id=attempt_id)

    async def _verified_fence(self, *, owner_id: str, attempt_id: str) -> dict[str, Any]:
        from hushh_mcp.services.pod_log_inventory import verified_erasure_fence

        return await verified_erasure_fence(
            owner_id=owner_id,
            configured_owner=self._owner_id,
            attempt_id=attempt_id,
            read_head=lambda: self._store.get_with_generation(self.HEAD),
            read_fence=self._read_fence,
            valid_identity=self._valid_identity,
        )

    async def fenced_record_keys(self, *, owner_id: str, attempt_id: str) -> list[str]:
        """Every chained record key behind this attempt's fence, chain-verified, for erasure."""
        return await self.fold_fenced(
            owner_id=owner_id, attempt_id=attempt_id, visit_reverse=lambda _: None
        )

    async def fold_fenced(
        self, *, owner_id: str, attempt_id: str, visit_reverse: Callable[[dict], None]
    ) -> list[str]:
        from hushh_mcp.services.pod_log_inventory import inventory_fenced_log

        return await inventory_fenced_log(
            verified_fence=lambda: self._verified_fence(owner_id=owner_id, attempt_id=attempt_id),
            read_record=self._store.get,
            unseal=self._unseal,
            record_sha=_record_sha,
            visit_reverse=visit_reverse,
        )

    async def fence_for_erasure(self, *, owner_id: str, attempt_id: str) -> None:
        """Close committed appends and ordinary replay on the existing head CAS.

        Only a log configured for this owner can accept the attempt. The trusted
        lifecycle caller still owns consent, incarnation and attempt authority;
        this storage primitive does not authenticate a network request. There is
        no unfreeze. It does not prove provider deletion or that orphan uploads
        have drained, and must never by itself mark account erasure complete.
        """
        if (
            not self._valid_identity(owner_id)
            or owner_id != self._owner_id
            or not self._valid_identity(attempt_id)
        ):
            raise PodLogFenced("log erasure authority unavailable")
        self._invalidate_read_caches()
        for _ in range(self._max_retries):
            raw, generation = await self._store.get_with_generation(self.HEAD)
            previous_fence = self._read_fence(raw) if raw is not None else None
            if previous_fence is not None:
                if previous_fence["attempt_id"] != attempt_id:
                    raise PodLogFenced("log erasure attempt does not match")
                return
            head = self._read_head(raw)
            await self._replay_head(head, use_cache=False)
            payload = {
                "kind": "pod_log_erasure_fence",
                "owner_id": owner_id,
                "attempt_id": attempt_id,
                "prior_head": {key: head[key] for key in ("seq", "key", "sha")}
                if head is not None
                else None,
            }
            # Pre-validation readers evaluate int(head['seq']) and require
            # key/sha. An invalid sequence and absent coordinates make those
            # readers refuse; a flag beside valid coordinates would be ignored.
            marker = _canonical(
                {
                    "version": 2,
                    "state": "fenced",
                    "seq": "fenced",
                    "sealedFence": base64.b64encode(self._seal(payload)).decode("ascii"),
                }
            )
            written = await self._store.put_if_generation(self.HEAD, marker, generation)
            if written is None:
                continue
            observed, observed_generation = await self._store.get_with_generation(self.HEAD)
            if observed != marker or observed_generation != written:
                raise PodLogConflict("log erasure fence persistence unconfirmed")
            self._read_fence(observed)
            self._invalidate_read_caches()
            return
        raise PodLogConflict("the log head kept moving during erasure fencing")

    # -- operations -------------------------------------------------------------------

    async def append(
        self, kind: str, payload: Any, *, expected_seq: int | None = None
    ) -> dict[str, Any]:
        """Append through the existing head CAS, optionally against a caller snapshot.

        Ordinary appends retain retry behavior. A snapshot-derived mutation must
        supply its observed sequence; a competing commit then requires the caller
        to reread and recompute rather than silently append stale state.
        """
        started = time.monotonic()
        if expected_seq is not None and (type(expected_seq) is not int or expected_seq < 0):
            raise ValueError("expected sequence must be a nonnegative integer")
        for _ in range(self._max_retries):
            seen = self._take_seen_head(expected_seq)
            head: Optional[dict[str, Any]]
            if seen is not None:
                head, generation = seen
            else:
                head_bytes, generation = await self._store.get_with_generation(self.HEAD)
                head = self._read_head(head_bytes)
                self._record_open_verified()
            if expected_seq is not None and (head["seq"] if head else 0) != expected_seq:
                raise PodLogConflict("the caller's log snapshot is stale")
            if head is not None:
                # Refuse a corrupt predecessor before publishing any successor.
                blob = self._get_cached_blob(head["key"])
                from_cache = blob is not None
                if blob is None:
                    blob = await self._store.get(head["key"])
                if blob is None:
                    raise PodLogTampered("the log head references a missing record")
                predecessor = self._unseal(blob)
                if (
                    not isinstance(predecessor, dict)
                    or type(predecessor.get("seq")) is not int
                    or predecessor["seq"] != head["seq"]
                    or predecessor.get("sha") != head["sha"]
                ):
                    self._invalidate_read_caches()
                    raise PodLogTampered("the log head and predecessor disagree")
                if not from_cache:
                    self._cache_sealed_blob(head["key"], blob)
            seq = (int(head["seq"]) + 1) if head else 1
            prev_key = head["key"] if head else None
            prev_sha = head["sha"] if head else None

            record = {
                "seq": seq,
                "kind": kind,
                "payload": payload,
                "prev_key": prev_key,
                "prev_sha": prev_sha,
                "sha": _record_sha(seq, kind, payload, prev_sha),
            }
            key = f"records/{seq:012d}-{secrets.token_hex(4)}.bin"
            sealed = self._seal(record)
            await self._store.put(key, sealed)

            new_head = _canonical({"seq": seq, "key": key, "sha": record["sha"]})
            if await self._store.put_if_generation(self.HEAD, new_head, generation) is not None:
                self._cache_sealed_blob(key, sealed)
                self._record_open_verified()
                pod_phase("append_committed", started)
                return record
            # Lost the race: our record object is an orphan the chain never
            # references. Re-read the pointer and try again.
        raise PodLogConflict("the log head kept moving; giving up after retries")

    async def replay(self) -> list[dict[str, Any]]:
        """Every record, oldest first, chain-verified. Raises on tampering.

        Concurrent calls on this log share one verified walk instead of each
        decrypting the whole history. A caller that joins a walk already in
        progress then verifies the tail from that walk's anchor to the head it
        observes, so it still sees every commit made before it called (and is
        still refused after an erasure fence). Every caller gets its own list;
        the record dicts are shared and must be treated as read-only. The shared
        walk stops when its last waiter is cancelled, and nothing keeps its
        records once every waiter has returned.
        """
        loop = asyncio.get_running_loop()
        while True:
            active = self._replay_flight
            if active is not None and not active.task.done() and active.task.get_loop() is loop:
                flight, joined = active, True
            else:
                flight, joined = self._start_replay_flight(loop), False
            flight.waiters += 1
            try:
                records, cursor = await asyncio.shield(flight.task)
            except asyncio.CancelledError:
                current = asyncio.current_task()
                if flight.task.cancelled() and current is not None and not current.cancelling():
                    # The last other waiter stopped the shared walk; start a new one.
                    continue
                if not flight.task.done() and flight.waiters <= 1:
                    flight.task.cancel()
                    self._release_replay_flight(flight)
                raise
            finally:
                flight.waiters -= 1
            break
        if joined:
            return await self._replay_catch_up(records, cursor)
        return list(records)

    def _start_replay_flight(self, loop: asyncio.AbstractEventLoop) -> _ReplayFlight:
        flight = _ReplayFlight(loop.create_task(self._replay_verified()))
        self._replay_flight = flight
        flight.task.add_done_callback(lambda _done: self._release_replay_flight(flight))
        return flight

    def _release_replay_flight(self, flight: _ReplayFlight) -> None:
        if self._replay_flight is flight:
            self._replay_flight = None

    async def _replay_catch_up(
        self, records: list[dict[str, Any]], cursor: PodLogCursor | None
    ) -> list[dict[str, Any]]:
        """Extend a joined walk to the head this caller observes, chain-anchored."""
        try:
            tail, _ = await self.replay_since(cursor)
        except PodLogConflict:
            # A tail past the bounded catch-up limits: verify the whole history.
            fresh, _ = await self._replay_verified()
            return fresh
        return [*records, *tail]

    async def _replay_verified(self) -> tuple[list[dict[str, Any]], PodLogCursor | None]:
        started = time.monotonic()
        head_bytes, _ = await self._store.get_with_generation(self.HEAD)
        head = self._read_head(head_bytes)
        self._record_open_verified()
        records, fetched_remote, newly_fetched = await self._replay_head_tracked(head)
        # A fence may have won while chain I/O was in flight. Do not release a
        # captured history after observing the durable closure.
        if fetched_remote:
            await self.require_open(force=True)
        for key, blob in reversed(newly_fetched):
            self._cache_sealed_blob(key, blob)
        pod_phase("replay_verified", started, records=len(records))
        cursor = PodLogCursor(head["seq"], head["key"], head["sha"]) if head else None
        return records, cursor

    async def replay_since(
        self,
        cursor: PodLogCursor | None = None,
        *,
        max_records: int = 10000,
        max_bytes: int = 64 * 1024 * 1024,
    ) -> tuple[list[dict[str, Any]], PodLogCursor | None]:
        """Verify new records back to a previously verified anchor, with bounded I/O.

        Callers keep only ciphertext projections and publish a new cursor after
        applying the complete batch. A rolled-back or divergent head is refused.
        An unchanged head reads no record objects, but still checks erasure.
        """
        started = time.monotonic()
        if type(max_records) is not int or max_records < 1:
            raise ValueError("max_records must be a positive integer")
        if type(max_bytes) is not int or max_bytes < 1:
            raise ValueError("max_bytes must be a positive integer")
        if cursor is not None:
            # The same strict shape checks apply to head and cached anchor.
            self._read_head(_canonical({"seq": cursor.seq, "key": cursor.key, "sha": cursor.sha}))
        raw, _ = await self._store.get_with_generation(self.HEAD)
        head = self._read_head(raw)
        self._record_open_verified()
        records, fetched_remote, newly_fetched = await self._replay_head_tracked(
            head, cursor=cursor, max_records=max_records, max_bytes=max_bytes
        )
        if fetched_remote:
            await self.require_open(force=True)
        for key, blob in reversed(newly_fetched):
            self._cache_sealed_blob(key, blob)
        next_cursor = PodLogCursor(head["seq"], head["key"], head["sha"]) if head else None
        pod_phase("replay_since_verified", started, records=len(records))
        return records, next_cursor

    async def fold_since(self, cursor, visit_reverse) -> PodLogCursor | None:
        """Fold verified records with bounded memory, including long idle tails.

        The visitor is provisional: it must retain results privately until this
        method returns after complete ancestry and erasure verification.
        """
        if cursor is not None:
            self._read_head(_canonical({"seq": cursor.seq, "key": cursor.key, "sha": cursor.sha}))
        observed_at = time.monotonic()
        raw, version = await self._store.get_with_generation(self.HEAD)
        head = self._read_head(raw)
        self._record_open_verified()
        _, fetched_remote, newly_fetched = await self._replay_head_tracked(
            head,
            cursor=cursor,
            visit_reverse=visit_reverse,
        )
        if fetched_remote:
            await self.require_open(force=True)
        for key, blob in reversed(newly_fetched):
            self._cache_sealed_blob(key, blob)
        if head is not None and self._open_lease_seconds > 0.0:
            self._seen_head = (observed_at, head, version)
        return PodLogCursor(head["seq"], head["key"], head["sha"]) if head else None

    async def _list_prefetch_record_keys(
        self,
        *,
        anchor_seq: int,
        head_seq: int,
        cursor: PodLogCursor | None,
    ) -> list[str]:
        """List unambiguous record keys strictly inside (anchor_seq, head_seq), newest first.

        Best-effort acceleration only: any listing failure returns ``[]`` so chain
        verification falls back cleanly to direct ``store.get`` reads. Sequences
        with multiple candidate objects (lost CAS orphans) are skipped so replay
        fetches only the authenticated ``prev_key`` named by its successor.
        """
        if isinstance(self._store, LocalObjectStore):
            return []
        list_fn = getattr(self._store, "list_page", None)
        if not callable(list_fn):
            return []
        initial_cursor = (
            cursor.key
            if (cursor is not None and type(self._store).__name__ == "PrefixTokenObjectStore")
            else ""
        )
        page_cursor = initial_cursor
        gap = head_seq - anchor_seq
        page_limit = min(1000, max(100, gap + 32))
        if not initial_cursor:
            # This listing starts at the first record ever written, however short
            # the gap. Without it the walk reads ``gap`` records one by one.
            page_limit = 1000
            if head_seq > gap * page_limit:
                return []
        by_seq: dict[int, Optional[str]] = {}
        max_pages = max((head_seq // 100) + 32, 64)
        for _ in range(max_pages):
            try:
                items, next_cursor = await list_fn("records", page_cursor, page_limit)
            except Exception:  # noqa: BLE001
                if page_limit > 100 and not by_seq and page_cursor == initial_cursor:
                    page_limit = 100
                    try:
                        items, next_cursor = await list_fn("records", page_cursor, page_limit)
                    except Exception:  # noqa: BLE001
                        return []
                else:
                    return []
            reached_head = False
            for rel in items:
                if not isinstance(rel, str):
                    continue
                match = _RECORD_KEY_SEQ_RE.fullmatch(rel)
                if match is None:
                    continue
                seq = int(match.group(1))
                if seq >= head_seq:
                    reached_head = True
                    continue
                if seq <= anchor_seq:
                    continue
                if seq in by_seq:
                    by_seq[seq] = None
                else:
                    by_seq[seq] = rel
            if reached_head or not next_cursor or next_cursor == page_cursor:
                break
            page_cursor = next_cursor
        return [key for _, key in sorted(by_seq.items(), reverse=True) if key is not None]

    async def _replay_head_tracked(
        self,
        head: Optional[dict[str, Any]],
        *,
        cursor: PodLogCursor | None = None,
        max_records: int | None = None,
        max_bytes: int | None = None,
        visit_reverse: Callable[[dict[str, Any]], None] | None = None,
        use_cache: bool = True,
    ) -> tuple[list[dict[str, Any]], bool, list[tuple[str, bytes]]]:
        fetched_remote = False
        newly_fetched: list[tuple[str, bytes]] = []
        newly_fetched_bytes = 0
        allow_cache = use_cache and self._cache_immutable_records

        anchor_seq = cursor.seq if cursor is not None else 0
        gap = (int(head["seq"]) - anchor_seq) if head is not None else 0
        prefetch_keys: list[str] = []
        if (
            head is not None
            and gap >= _PREFETCH_MIN_GAP
            and (max_records is None or gap <= max_records)
            and not isinstance(self._store, LocalObjectStore)
            and callable(getattr(self._store, "list_page", None))
        ):
            listed = await self._list_prefetch_record_keys(
                anchor_seq=anchor_seq,
                head_seq=int(head["seq"]),
                cursor=cursor,
            )
            if listed:
                seen_keys: set[str] = set()
                for candidate in (head["key"], *listed):
                    if candidate in seen_keys:
                        continue
                    seen_keys.add(candidate)
                    if allow_cache and self._get_cached_blob(candidate) is not None:
                        continue
                    prefetch_keys.append(candidate)

        in_flight: dict[str, asyncio.Task[Any]] = {}
        batch_key_tasks: dict[str, asyncio.Task[dict[str, Optional[bytes]]]] = {}
        pending_batches: set[asyncio.Task[dict[str, Optional[bytes]]]] = set()
        batched_blobs: dict[str, Optional[bytes]] = {}
        # Keys still to fetch, newest first: the order the chain walk needs them.
        prefetch_queue: deque[str] = deque(prefetch_keys)
        # Keys a bulk reply left out, newest first: each is read on its own.
        single_queue: deque[str] = deque()
        prefetched_bytes = 0
        aborted = False
        batch_failed = False

        get_many_fn = getattr(self._store, "get_many", None)
        store_dict = getattr(self._store, "__dict__", {})
        use_batch_prefetch = (
            bool(prefetch_keys)
            and callable(get_many_fn)
            and ("get" not in store_dict or "get_many" in store_dict)
        )
        sem = asyncio.Semaphore(_PREFETCH_CONCURRENCY) if prefetch_keys else None
        # A fresh read (erasure fencing) never joins another walk's downloads.
        shared = self._shared_reads if use_cache else None

        async def _store_get(target_key: str) -> Optional[bytes]:
            from hushh_mcp.services.pod_s3_object_store import (
                PodMultiCloudStorageError,
                PodMultiCloudStorageForbidden,
            )

            for delay in (*_HISTORY_READ_RETRY_SECONDS, None):
                try:
                    if shared is None:
                        return await self._store.get(target_key)
                    return await shared.get(target_key, self._store.get)
                except PodMultiCloudStorageForbidden:
                    raise
                except PodMultiCloudStorageError:
                    if delay is None or aborted:
                        raise
                await asyncio.sleep(delay)
            raise AssertionError("unreachable")

        def _read_singly(keys: list[str]) -> None:
            nonlocal single_queue
            for key in keys:
                batch_key_tasks.pop(key, None)
            # Zero-padded sequences make key order the chain order.
            single_queue = deque(sorted([*keys, *single_queue], reverse=True))

        async def _fetch_speculative(target_key: str) -> Any:
            nonlocal prefetched_bytes
            if sem is None:
                return _PREFETCH_SKIPPED
            async with sem:
                if aborted or (max_bytes is not None and prefetched_bytes > max_bytes):
                    return _PREFETCH_SKIPPED
                blob_data = await _store_get(target_key)
                if blob_data is not None:
                    prefetched_bytes += len(blob_data)
                return blob_data

        async def _fetch_batch_speculative(batch_keys: list[str]) -> dict[str, Optional[bytes]]:
            nonlocal prefetched_bytes, batch_failed
            if aborted or not callable(get_many_fn):
                return {}
            if batch_failed:
                _read_singly(batch_keys)
                return {}
            if max_bytes is not None and prefetched_bytes > max_bytes:
                return {}
            try:
                if shared is None:
                    result = await get_many_fn(batch_keys, prefix="records")
                else:
                    result = await shared.get_many(
                        batch_keys, lambda keys: get_many_fn(keys, prefix="records")
                    )
            except Exception:  # noqa: BLE001
                result = None
            if not isinstance(result, dict):
                batch_failed = True
                _read_singly(batch_keys)
                return {}
            for value in result.values():
                if isinstance(value, bytes):
                    prefetched_bytes += len(value)
            omitted = [key for key in batch_keys if key not in result]
            if omitted:
                # The store caps a bulk reply by size, so these records are large. Read
                # them side by side; the rest of the history still goes in bulk.
                _read_singly(omitted)
            return result

        def _schedule_prefetch() -> None:
            if aborted:
                return
            bulk = use_batch_prefetch and not batch_failed
            while (
                (single_queue or (prefetch_queue and not bulk))
                and len(in_flight) < _PREFETCH_LOOKAHEAD
                and (max_bytes is None or prefetched_bytes <= max_bytes)
            ):
                next_key = (single_queue or prefetch_queue).popleft()
                in_flight[next_key] = asyncio.create_task(_fetch_speculative(next_key))
            if bulk and not single_queue:
                while (
                    prefetch_queue
                    and len(pending_batches) < _PREFETCH_BATCH_CONCURRENCY
                    and (max_bytes is None or prefetched_bytes <= max_bytes)
                ):
                    chunk = [
                        prefetch_queue.popleft()
                        for _ in range(min(_PREFETCH_BATCH_SIZE, len(prefetch_queue)))
                    ]
                    batch_task = asyncio.create_task(_fetch_batch_speculative(chunk))
                    pending_batches.add(batch_task)
                    for chunk_key in chunk:
                        batch_key_tasks[chunk_key] = batch_task

        def _remember_fetched(key: str, blob: bytes) -> None:
            nonlocal newly_fetched_bytes
            if not allow_cache:
                return
            if (
                len(newly_fetched) < _RECORD_BLOB_CACHE_MAX_ENTRIES
                and newly_fetched_bytes + len(blob) <= _RECORD_BLOB_CACHE_MAX_BYTES
            ):
                newly_fetched.append((key, blob))
                newly_fetched_bytes += len(blob)

        async def _read_record(key: str) -> Optional[bytes]:
            nonlocal fetched_remote
            if allow_cache:
                cached = self._get_cached_blob(key)
                if cached is not None:
                    return cached
            if key in batched_blobs:
                batched_val = batched_blobs.pop(key)
                _schedule_prefetch()
                fetched_remote = True
                if isinstance(batched_val, bytes):
                    _remember_fetched(key, batched_val)
                    return batched_val
                return None
            while (batch_task := batch_key_tasks.pop(key, None)) is not None:
                batch_result = await batch_task
                pending_batches.discard(batch_task)
                for res_key, res_val in batch_result.items():
                    if res_key != key:
                        batch_key_tasks.pop(res_key, None)
                        batched_blobs[res_key] = res_val
                _schedule_prefetch()
                if key in batch_result:
                    fetched_remote = True
                    hit_val = batch_result[key]
                    if isinstance(hit_val, bytes):
                        _remember_fetched(key, hit_val)
                        return hit_val
                    return None
            task = in_flight.pop(key, None)
            _schedule_prefetch()
            if task is not None:
                speculative = await task
                if speculative is not _PREFETCH_SKIPPED:
                    fetched_remote = True
                    if isinstance(speculative, bytes):
                        _remember_fetched(key, speculative)
                        return speculative
                    return None
            fetched_remote = True
            for queue in (single_queue, prefetch_queue):
                if queue and queue[0] == key:
                    queue.popleft()
            blob = await _store_get(key)
            if blob is not None:
                _remember_fetched(key, blob)
            return blob

        if shared is not None:
            shared.begin()
        _schedule_prefetch()
        try:
            records = await replay_chain(
                head,
                read_record=_read_record,
                unseal=self._unseal,
                record_sha=_record_sha,
                cursor=cursor,
                max_records=max_records,
                max_bytes=max_bytes,
                visit_reverse=visit_reverse,
            )
        except (PodLogTampered, PodLogFenced):
            self._invalidate_read_caches()
            raise
        finally:
            aborted = True
            if shared is not None:
                shared.end()
            batched_blobs.clear()
            batch_key_tasks.clear()
            all_pending: list[asyncio.Task[Any]] = list(in_flight.values()) + list(pending_batches)
            in_flight.clear()
            pending_batches.clear()
            if all_pending:
                for pending_task in all_pending:
                    pending_task.cancel()
                await asyncio.gather(*all_pending, return_exceptions=True)
        return records, fetched_remote, newly_fetched

    async def _replay_head(
        self,
        head: Optional[dict[str, Any]],
        *,
        cursor: PodLogCursor | None = None,
        max_records: int | None = None,
        max_bytes: int | None = None,
        use_cache: bool = True,
    ) -> list[dict[str, Any]]:
        records, _, newly_fetched = await self._replay_head_tracked(
            head,
            cursor=cursor,
            max_records=max_records,
            max_bytes=max_bytes,
            use_cache=use_cache,
        )
        for key, blob in reversed(newly_fetched):
            self._cache_sealed_blob(key, blob)
        return records
