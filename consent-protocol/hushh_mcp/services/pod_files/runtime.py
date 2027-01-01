"""One owner library and bounded admission in the pod's single worker."""

from __future__ import annotations

import asyncio
import os
from collections.abc import Awaitable, Callable
from contextlib import asynccontextmanager, contextmanager
from contextvars import ContextVar
from typing import Any, TypeVar

from hushh_mcp.services.pod_files.library import FilesLibrary, FilesRefused
from hushh_mcp.services.pod_files.storage import FilesGcsStore, FilesPrefixStore
from hushh_mcp.services.pod_workspace import (
    WorkspaceCheckpointLibrary,
    WorkspaceCliRuntime,
)
from hushh_mcp.services.wiki_memory import (
    WIKI_KEYRING_EAGER_MIGRATE_ENV as WIKI_KEYRING_EAGER_MIGRATE_ENV,
)
from hushh_mcp.services.wiki_memory import (
    WIKI_KEYRING_WRITE_V2_ENV as WIKI_KEYRING_WRITE_V2_ENV,
)
from hushh_mcp.services.wiki_memory import (
    WikiLibrary,
    wiki_keyring_eager_migrate_enabled,
)
from hushh_mcp.services.wiki_memory import (
    wiki_keyring_write_v2_enabled as wiki_keyring_write_v2_enabled,
)

_library: FilesLibrary | None = None
_wiki_library: WikiLibrary | None = None
_workspace_runtime: WorkspaceCliRuntime | None = None
_condition = asyncio.Condition()
_mutation = asyncio.Lock()
_building = asyncio.Lock()
_wake_keyring_migration = asyncio.Lock()
_T = TypeVar("_T")
_active = 0
_draining = False


def custody_key_reference() -> str:
    """The same owner key reference for operation and retention checks."""
    from hushh_mcp.services.byoc_key_custody import KEY_VAULT_KEY_ENV, KMS_KEY_ENV

    raw = str(os.getenv(KEY_VAULT_KEY_ENV) or os.getenv(KMS_KEY_ENV) or "").strip()
    if raw:
        return raw
    if (os.getenv("HUSSH_POD_CUSTODY_MODE") or "").strip().lower() == "hub_broker":
        return "hub_broker"
    return ""


async def _ready(build: Callable[[], _T], built: Callable[[], object | None]) -> _T:
    """Build once in a worker thread: resolving the owner's key can wait on the hub.

    Dev, 2026-12-20: built on the event loop, the first file listing froze every
    chat on the agent for 2.1 s while the hub answered.
    """
    if built() is None:
        async with _building:
            if built() is None:
                return await asyncio.to_thread(build)
    return build()


def active_library() -> FilesLibrary:
    global _library
    if os.getenv("POD_FILES_ENABLED", "").lower() not in {"1", "true"}:
        raise FilesRefused("FILES_NOT_ENABLED", 503)
    if _library is None:
        from hushh_mcp.services.byoc_key_custody import resolve_pod_log_key
        from hushh_mcp.services.pod_memory_service import _resolve_log
        from hushh_mcp.services.pod_session_authority import active_session_authority

        owner_id = os.environ["HUSSH_ID"]
        key = resolve_pod_log_key()
        authority = active_session_authority()
        authority_log = getattr(getattr(authority, "_store", None), "_log", None)
        if authority_log is not None and getattr(authority_log, "_owner_id", None) == owner_id:
            log = authority_log
        else:
            log = _resolve_log(log_key=key)
        if log is None:
            raise FilesRefused("FILES_RECOVERY_UNAVAILABLE", 503)

        async def check() -> None:
            from hushh_mcp.services.pod_role import require_serving_role

            await require_serving_role()
            await require_files_access()
            await log.require_open()
            current_authority = active_session_authority()
            if current_authority is None:
                raise FilesRefused("FILES_AUTHORITY_UNAVAILABLE", 503)
            await current_authority.require_held()

        from hushh_mcp.services.pod_platform import workload_platform
        from hushh_mcp.services.pod_s3_object_store import PREFIX_TOKEN_URL_ENV

        prefix_token_url = (os.getenv(PREFIX_TOKEN_URL_ENV) or "").strip()
        if prefix_token_url:
            store = FilesPrefixStore(prefix_token_url, subprefix="files/v1")
        elif workload_platform() == "azure":
            from .azure_storage import FilesAzureStore

            url = os.environ["POD_STORAGE_AZURE_BLOB_URL"].rstrip("/") + "/files/v1"
            store = FilesAzureStore(
                url, account_id=os.environ["POD_FILES_AZURE_STORAGE_RESOURCE_ID"]
            )
        else:
            prefix = os.environ["POD_STORAGE_GCS_PREFIX"].strip("/") + "/files/v1"
            store = FilesGcsStore(os.environ["POD_STORAGE_GCS_BUCKET"], prefix)
        _library = FilesLibrary(
            owner=owner_id,
            key=key,
            store=store,
            check=check,
        )
    return _library


def active_wiki_library() -> WikiLibrary:
    """Return the Pod's encrypted Personal Wiki library under the same custody fence."""
    global _wiki_library
    files = active_library()
    if _wiki_library is None:
        from hushh_mcp.services.byoc_key_custody import resolve_pod_log_key

        generation = int(os.getenv("POD_ACCOUNT_GENERATION", "0") or "0")
        library_id = os.getenv("POD_WIKI_LIBRARY_ID", "default") or "default"
        _wiki_library = WikiLibrary(
            owner=files.owner,
            key=resolve_pod_log_key(),
            store=files.store,
            check=files.check,
            account_generation=generation,
            library_id=library_id,
        )
    return _wiki_library


def _resolve_pod_root_workspace_store(files_store: Any) -> Any:
    """Place `workspaces/v1/<ws_id>` under the pod root prefix rather than `files/v1/workspaces/v1`."""
    from hushh_mcp.services.pod_platform import workload_platform
    from hushh_mcp.services.pod_s3_object_store import PREFIX_TOKEN_URL_ENV

    if isinstance(files_store, FilesPrefixStore):
        prefix_token_url = (
            os.getenv(PREFIX_TOKEN_URL_ENV) or f"{files_store._origin}/{files_store._base_prefix}"
        ).strip()
        if prefix_token_url:
            return FilesPrefixStore(
                prefix_token_url,
                subprefix="",
                token_provider=files_store._token_provider,
                session=files_store._session,
            )
    if isinstance(files_store, FilesGcsStore) and os.getenv("POD_STORAGE_GCS_BUCKET"):
        root_prefix = os.getenv("POD_STORAGE_GCS_PREFIX", "").strip("/")
        if root_prefix:
            return FilesGcsStore(os.environ["POD_STORAGE_GCS_BUCKET"], root_prefix)
    if workload_platform() == "azure" and os.getenv("POD_STORAGE_AZURE_BLOB_URL"):
        from .azure_storage import FilesAzureStore

        if isinstance(files_store, FilesAzureStore) and os.getenv(
            "POD_FILES_AZURE_STORAGE_RESOURCE_ID"
        ):
            root_url = os.environ["POD_STORAGE_AZURE_BLOB_URL"].rstrip("/")
            return FilesAzureStore(
                root_url, account_id=os.environ["POD_FILES_AZURE_STORAGE_RESOURCE_ID"]
            )
    return files_store


def active_workspace_runtime() -> WorkspaceCliRuntime:
    """Return the Pod's encrypted CLI workspace runtime under the same custody fence (#9511)."""
    global _workspace_runtime
    files = active_library()
    if _workspace_runtime is None:
        from hushh_mcp.services.byoc_key_custody import resolve_pod_log_key

        generation = int(os.getenv("POD_ACCOUNT_GENERATION", "0") or "0")
        ws_store = _resolve_pod_root_workspace_store(files.store)
        checkpoints = WorkspaceCheckpointLibrary(
            owner=files.owner,
            key=resolve_pod_log_key(),
            store=ws_store,
            check=files.check,
            account_generation=generation,
        )
        _workspace_runtime = WorkspaceCliRuntime(checkpoints)
    return _workspace_runtime


@asynccontextmanager
async def workspace_operation(*, mutation: bool = False):
    """Admit a Pod CLI workspace read or mutation under single-worker drain fencing."""
    global _active
    from hushh_mcp.services.pod_upgrade_admission import ADMISSION, pod_incarnation

    async with _condition:
        if _draining:
            raise FilesRefused("FILES_DRAINING", 503)
        _active += 1
    permit: Any = None
    try:
        permit = await ADMISSION.acquire_turn(incarnation=pod_incarnation())
        ws = await _ready(active_workspace_runtime, lambda: _workspace_runtime)
        await ws.checkpoints.check()
        await ws.checkpoints.store.verify_bucket(custody_key_reference())
        if mutation:
            async with _mutation:
                await require_files_access(manage=True)
                yield ws
        else:
            yield ws
    finally:
        try:
            if permit is not None:
                await permit.release()
        finally:
            async with _condition:
                _active -= 1
                _condition.notify_all()


async def ensure_wiki_keyring_migrated_on_wake(
    wiki: WikiLibrary,
    *,
    force: bool = False,
) -> dict[str, Any]:
    """Eagerly, idempotently re-wrap legacy v1 deterministic-key Wiki pages on first pod wake.

    3-step zero-downtime rollback safety:
    - Step 1 (default, both ``HUSSH_WIKI_KEYRING_WRITE_V2`` and
      ``HUSSH_WIKI_KEYRING_EAGER_MIGRATE`` unset / ``"0"``): deploys the dual v1+v2 reader
      everywhere while new/batch/rotated v1 pages still write rollback-safe v1 heads carrying
      ``content_key_b64``.
    - Step 2 (``HUSSH_WIKI_KEYRING_WRITE_V2=1``): switches new/batch/rotated pages to HWK2 v2
      random-salt keyring heads (zero ``content_key_b64`` in head, irreversible shredding).
    - Step 3 (``HUSSH_WIKI_KEYRING_EAGER_MIGRATE=1``): implies HWK2 v2 writes and runs
      one-time crash-safe wake re-encryption converting legacy v1 pages (including trashed
      pages, isolating damaged pages) into HWK2 unless ``force=True`` is explicitly passed.

    Crash-safe: if interrupted mid-migration, the next wake resumes from the last committed
    head/checkpoint without losing data. Once complete (or when no legacy v1 pages exist),
    subsequent operations on this pod wake short-circuit in O(1).
    """
    if not force and not wiki_keyring_eager_migrate_enabled():
        return {"status": "disabled", "migrated_count": 0}
    if not force and getattr(wiki, "_wake_keyring_migration_done", False):
        cached_damaged = list(getattr(wiki, "_wake_keyring_migration_damaged_ids", ()))
        if cached_damaged:
            return {
                "status": "partial",
                "migrated_count": 0,
                "skipped_damaged_page_ids": cached_damaged,
            }
        return {"status": "already_completed", "migrated_count": 0}
    async with _wake_keyring_migration:
        if not force and getattr(wiki, "_wake_keyring_migration_done", False):
            cached_damaged = list(getattr(wiki, "_wake_keyring_migration_damaged_ids", ()))
            if cached_damaged:
                return {
                    "status": "partial",
                    "migrated_count": 0,
                    "skipped_damaged_page_ids": cached_damaged,
                }
            return {"status": "already_completed", "migrated_count": 0}
        result = dict(await wiki.migrate_legacy_v1_pages_to_keyring(delete_retired_blobs=True))
        status = result.get("status")
        damaged = list(result.get("skipped_damaged_page_ids") or ())
        if status in {"completed", "already_completed", "noop"}:
            wiki._wake_keyring_migration_done = True
            wiki._wake_keyring_migration_damaged_ids = []
        elif status == "partial" and not result.get("skipped_pending_batches") and damaged:
            # Avoid O(N) head scans on every read in this wake when only damaged pages remain;
            # the durable checkpoint stays uncompleted so repair/cold-boot can finish cleanly.
            wiki._wake_keyring_migration_done = True
            wiki._wake_keyring_migration_damaged_ids = damaged
        return result


async def wake_migrate_pod_wiki_keyring(*, force: bool = False) -> dict[str, Any]:
    """Explicit pod-wake hook to run eager one-time legacy v1 -> sealed keyring migration."""
    if not force and not wiki_keyring_eager_migrate_enabled():
        return {"status": "disabled", "migrated_count": 0}
    async with wiki_operation(mutation=False, _skip_wake_migration=True) as wiki:
        async with _mutation:
            return await ensure_wiki_keyring_migrated_on_wake(wiki, force=force)


@asynccontextmanager
async def wiki_operation(*, mutation: bool = False, _skip_wake_migration: bool = False):
    """Admit a Pod Personal Wiki read or mutation under single-worker fencing."""
    global _active
    from hushh_mcp.services.pod_upgrade_admission import ADMISSION, pod_incarnation

    async with _condition:
        if _draining:
            raise FilesRefused("FILES_DRAINING", 503)
        _active += 1
    permit: Any = None
    try:
        permit = await ADMISSION.acquire_turn(incarnation=pod_incarnation())
        wiki = await _ready(active_wiki_library, lambda: _wiki_library)
        await wiki.check()
        await wiki.store.verify_bucket(custody_key_reference())
        if mutation:
            async with _mutation:
                await require_files_access(manage=True)
                if not _skip_wake_migration and wiki_keyring_eager_migrate_enabled():
                    await ensure_wiki_keyring_migrated_on_wake(wiki)
                yield wiki
        else:
            if (
                not _skip_wake_migration
                and wiki_keyring_eager_migrate_enabled()
                and not getattr(wiki, "_wake_keyring_migration_done", False)
            ):
                async with _mutation:
                    await ensure_wiki_keyring_migrated_on_wake(wiki)
            yield wiki
    finally:
        try:
            if permit is not None:
                await permit.release()
        finally:
            async with _condition:
                _active -= 1
                _condition.notify_all()


@asynccontextmanager
async def operation(*, mutation: bool = False):
    global _active
    from hushh_mcp.services.pod_upgrade_admission import ADMISSION, pod_incarnation

    async with _condition:
        if _draining:
            raise FilesRefused("FILES_DRAINING", 503)
        _active += 1
    permit: Any = None
    try:
        permit = await ADMISSION.acquire_turn(incarnation=pod_incarnation())
        library = await _ready(active_library, lambda: _library)
        await library.check()
        await library.store.verify_bucket(custody_key_reference())
        if mutation:
            async with _mutation:
                await require_files_access(manage=True)
                yield library
        else:
            yield library
    finally:
        try:
            if permit is not None:
                await permit.release()
        finally:
            async with _condition:
                _active -= 1
                _condition.notify_all()


async def fence_files() -> None:
    """Refuse new work, then await current writers before the erasure receipt."""
    global _draining
    async with _condition:
        _draining = True
        await asyncio.wait_for(_condition.wait_for(lambda: _active == 0), timeout=30)


# Admission is bound by the HTTP/session owner, never supplied by model arguments.

_files_access: ContextVar[Callable[[], Awaitable[None]] | None] = ContextVar(
    "files_access", default=None
)
_files_manage: ContextVar[Callable[[], Awaitable[None]] | None] = ContextVar(
    "files_manage", default=None
)


@contextmanager
def files_access(
    check: Callable[[], Awaitable[None]],
    *,
    manage: Callable[[], Awaitable[None]] | None = None,
):
    token = _files_access.set(check)
    manager = _files_manage.set(manage or check)
    try:
        yield
    finally:
        _files_manage.reset(manager)
        _files_access.reset(token)


async def require_files_access(*, manage: bool = False) -> None:
    check = (_files_manage if manage else _files_access).get()
    if check is None:
        raise FilesRefused("FILES_AUTHORITY_REQUIRED", 403)
    await check()


async def run_wiki_maintenance_tick(
    *,
    idempotency_key: str,
    reference_date: str | None = None,
    max_pages_per_tick: int = 8,
) -> dict[str, Any]:
    """Execute one bounded, drain-fenced Personal Wiki maintenance tick on the owner pod."""
    from hushh_mcp.services.wiki_memory import WikiMaintenanceRunner

    async with wiki_operation(mutation=True) as wiki:
        runner = WikiMaintenanceRunner(wiki)
        return dict(
            await runner.run_tick(
                idempotency_key=idempotency_key,
                reference_date=reference_date,
                max_pages_per_tick=max_pages_per_tick,
            )
        )
