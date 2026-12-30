"""Encrypted versioned Personal Wiki library over Pod/Local Files object stores."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import secrets
import time
from collections.abc import Awaitable, Callable
from typing import Any

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from hushh_mcp.services.pod_object_version import ABSENT, ObjectVersion

from .contracts import (
    MAX_BATCH_PAGES,
    WIKI_HOT_MAX_CHARS,
    WikiCaptureCheckpoint,
    WikiPageRevision,
    WikiProjectionReceipt,
    WikiRefused,
    WikiSourceRef,
    WikiTombstone,
    canonical_request_fingerprint,
    replace_markdown_section,
    validate_batch_id,
    validate_claim_id,
    validate_folder,
    validate_idempotency_key,
    validate_page_id,
    validate_projection_domain,
    validate_projection_json_path,
    validate_projection_receipt_id,
    validate_source_id,
    validate_title,
    validate_tombstone_id,
)
from .index_and_search import BacklinkGraph, ClaimIndex, LexicalSearchIndex, tokenize_wiki_text

KEYRING_MAGIC = b"HWK2"
KEYRING_MIGRATION_CHECKPOINT = "keyring_v2_migration"
HOT_DIGEST_PINS_CHECKPOINT = "hot_digest_pins"
WIKI_KEYRING_WRITE_V2_ENV = "HUSSH_WIKI_KEYRING_WRITE_V2"
WIKI_KEYRING_EAGER_MIGRATE_ENV = "HUSSH_WIKI_KEYRING_EAGER_MIGRATE"
_TRUTHY_ENV_VALUES = frozenset({"1", "true", "yes", "on"})
_DAMAGED_MIGRATION_ERROR_CODES = frozenset(
    {
        "WIKI_INTEGRITY_FAILURE",
        "WIKI_SCHEMA_INVALID",
        "WIKI_NOT_FOUND",
        "WIKI_IDEMPOTENCY_CONFLICT",
    }
)


def wiki_keyring_eager_migrate_enabled() -> bool:
    """Return True only when operators explicitly enable eager legacy v1 -> HWK2 wake migration."""
    return (os.getenv(WIKI_KEYRING_EAGER_MIGRATE_ENV) or "0").strip().lower() in _TRUTHY_ENV_VALUES


def wiki_keyring_write_v2_enabled() -> bool:
    """Return True when new/rotated Wiki pages should write HWK2 v2 random-salt keyring heads.

    3-step zero-downtime rollout contract:
    - Step 1 (default, both env toggles unset/``"0"``): dual v1+v2 reader; new pages, batch
      creates, and v1 rotations write rollback-safe v1 heads carrying ``content_key_b64``.
    - Step 2 (``HUSSH_WIKI_KEYRING_WRITE_V2=1``): new pages, batch creates, and rotations
      write HWK2 v2 random-salt keyring heads (zero ``content_key_b64`` in head).
    - Step 3 (``HUSSH_WIKI_KEYRING_EAGER_MIGRATE=1``): implies HWK2 v2 writes and triggers
      one-time crash-safe wake migration converting legacy v1 pages into HWK2.
    """
    if (os.getenv(WIKI_KEYRING_WRITE_V2_ENV) or "0").strip().lower() in _TRUTHY_ENV_VALUES:
        return True
    return wiki_keyring_eager_migrate_enabled()


def _aad_bytes(*, owner: str, account_generation: int, library_id: str, path: str) -> bytes:
    return f"{owner}:{account_generation}:{library_id}:{path}".encode("utf-8")


def open_revision_with_page_key(
    ciphertext: bytes,
    *,
    page_content_key: bytes,
    owner: str,
    account_generation: int = 0,
    library_id: str = "default",
    path: str,
) -> WikiPageRevision:
    """Open a single immutable revision using only that page's 256-bit content key."""
    if len(page_content_key) != 32 or len(ciphertext) < 28:
        raise WikiRefused("WIKI_INTEGRITY_FAILURE", 409)
    try:
        plaintext = AESGCM(page_content_key).decrypt(
            ciphertext[:12],
            ciphertext[12:],
            _aad_bytes(
                owner=owner,
                account_generation=account_generation,
                library_id=library_id,
                path=path,
            ),
        )
    except Exception as exc:
        raise WikiRefused("WIKI_INTEGRITY_FAILURE", 409) from exc
    return WikiPageRevision.from_storage_bytes(plaintext)


class WikiLibrary:
    """Encrypted personal wiki store with per-page keys, CAS heads, and rebuildable indexes."""

    def __init__(
        self,
        *,
        owner: str,
        key: bytes,
        store: Any,
        check: Callable[[], Awaitable[None]],
        account_generation: int = 0,
        library_id: str = "default",
        write_v2_keyring: bool | None = None,
    ) -> None:
        if (
            not owner
            or len(key) != 32
            or type(account_generation) is not int
            or account_generation < 0
            or not library_id
        ):
            raise ValueError("WikiLibrary requires owner, 32-byte key, generation, and library_id")
        if write_v2_keyring is not None and type(write_v2_keyring) is not bool:
            raise ValueError("write_v2_keyring must be a bool or None")
        self.owner = owner
        self.store = store
        self.check = check
        self.account_generation = account_generation
        self.library_id = library_id
        self._write_v2_keyring_override: bool | None = write_v2_keyring

        scope = f"{owner}/{account_generation}/{library_id}".encode("utf-8")
        self._enc_key = HKDF(
            algorithm=hashes.SHA256(),
            length=32,
            salt=None,
            info=b"hussh/pod-wiki/enc/v1/" + scope,
        ).derive(key)
        self._names_key = HKDF(
            algorithm=hashes.SHA256(),
            length=32,
            salt=None,
            info=b"hussh/pod-wiki/names/v1/" + scope,
        ).derive(key)
        self._page_key_root = HKDF(
            algorithm=hashes.SHA256(),
            length=32,
            salt=None,
            info=b"hussh/pod-wiki/page-keys/v1/" + scope,
        ).derive(key)
        self._keyring_wrap_key = HKDF(
            algorithm=hashes.SHA256(),
            length=32,
            salt=None,
            info=b"hussh/pod-wiki/keyring-wrap/v2/" + scope,
        ).derive(key)
        self._keyring_loaded: bool = False
        self._keyring_epoch: int = 0
        self._keyring_deks: dict[tuple[str, int], bytes] = {}
        self._keyring_page_epochs: dict[str, int] = {}
        self._keyring_erased_pages: set[str] = set()
        self._keyring_erased_epochs: dict[str, set[int]] = {}
        self._wake_keyring_migration_done: bool = False
        self._wake_keyring_migration_damaged_ids: list[str] = []

    @property
    def keyring_epoch(self) -> int:
        return self._keyring_epoch

    @property
    def write_v2_keyring(self) -> bool:
        """Return True when new/rotated Wiki pages should write HWK2 v2 keyring heads."""
        if self._write_v2_keyring_override is not None:
            return self._write_v2_keyring_override
        return wiki_keyring_write_v2_enabled()

    def _derive_legacy_v1_page_content_key(self, page_id: str, key_epoch: int = 0) -> bytes:
        """Deterministic v1 page content key derivation for Step-1 rollback writes and migration."""
        return HKDF(
            algorithm=hashes.SHA256(),
            length=32,
            salt=None,
            info=f"page-key:{page_id}:{key_epoch}".encode("utf-8"),
        ).derive(self._page_key_root)

    def _mint_random_page_dek(self, page_id: str, key_epoch: int) -> bytes:
        """Mint an independent 256-bit DEK with unstored 128-bit random salt.

        Because the random salt is never persisted anywhere, destroying the wrapped DEK
        slot in the sealed monotonic keyring makes prior ciphertexts mathematically
        unrecoverable even to a holder of the owner's master key.
        """
        validated_id = validate_page_id(page_id)
        random_salt = secrets.token_bytes(16)
        return HKDF(
            algorithm=hashes.SHA256(),
            length=32,
            salt=random_salt,
            info=(
                f"hussh/pod-wiki/dek/v2/{self.owner}/{self.account_generation}/"
                f"{self.library_id}/{validated_id}/{key_epoch}"
            ).encode("utf-8"),
        ).derive(self._page_key_root)

    def _keyring_path(self) -> str:
        return f"wiki/v1/custody/{self._opaque('keyring')}.bin"

    def _private_fact_path(self, domain: str, json_path: str) -> str:
        clean_domain = validate_projection_domain(domain)
        clean_path = validate_projection_json_path(json_path)
        return (
            f"wiki/v1/private_facts/{self._opaque(f'private_fact:{clean_domain}:{clean_path}')}.bin"
        )

    def _keyring_outer_aad(self, path: str, epoch: int) -> bytes:
        return (
            f"hussh/pod-wiki/keyring/v2|{self.owner}|{self.account_generation}|"
            f"{self.library_id}|{path}|epoch={epoch}"
        ).encode("utf-8")

    def _keyring_entry_aad(self, page_id: str, key_epoch: int) -> bytes:
        return (
            f"hussh/pod-wiki/page-dek/v2|{self.owner}|{self.account_generation}|"
            f"{self.library_id}|{page_id}|epoch={key_epoch}"
        ).encode("utf-8")

    def _is_epoch_erased(self, page_id: str, key_epoch: int) -> bool:
        return (
            page_id in self._keyring_erased_pages
            or key_epoch in self._keyring_erased_epochs.get(page_id, set())
        )

    def _purge_erased_slots_in_memory(self) -> None:
        for pid in list(self._keyring_erased_pages):
            self._keyring_page_epochs.pop(pid, None)
            for slot in [k for k in self._keyring_deks if k[0] == pid]:
                del self._keyring_deks[slot]
        for pid, dead_epochs in list(self._keyring_erased_epochs.items()):
            for ep in dead_epochs:
                self._keyring_deks.pop((pid, ep), None)

    def export_keyring_snapshot(self) -> dict[str, Any]:
        """Export active wrapped page DEKs and monotonic erase-wins metadata (zero raw plaintext DEKs)."""
        aead = AESGCM(self._keyring_wrap_key)
        entries: list[dict[str, Any]] = []
        for (page_id, key_epoch), dek in sorted(self._keyring_deks.items()):
            if self._is_epoch_erased(page_id, key_epoch):
                continue
            nonce = secrets.token_bytes(12)
            wrapped = nonce + aead.encrypt(nonce, dek, self._keyring_entry_aad(page_id, key_epoch))
            entries.append(
                {
                    "page_id": page_id,
                    "key_epoch": key_epoch,
                    "wrapped_b64": base64.b64encode(wrapped).decode("ascii"),
                }
            )
        erased_epochs_out = {
            pid: sorted(eps) for pid, eps in sorted(self._keyring_erased_epochs.items()) if eps
        }
        return {
            "format": 2,
            "owner": self.owner,
            "account_generation": self.account_generation,
            "library_id": self.library_id,
            "keyring_epoch": self._keyring_epoch,
            "erased_pages": sorted(self._keyring_erased_pages),
            "erased_epochs": erased_epochs_out,
            "page_epochs": dict(sorted(self._keyring_page_epochs.items())),
            "entries": entries,
        }

    def _seal_keyring_snapshot(self, path: str, snapshot: dict[str, Any], epoch: int) -> bytes:
        payload = json.dumps(
            {**snapshot, "keyring_epoch": epoch},
            sort_keys=True,
            separators=(",", ":"),
            ensure_ascii=False,
        ).encode("utf-8")
        nonce = secrets.token_bytes(12)
        ct = AESGCM(self._keyring_wrap_key).encrypt(
            nonce, payload, self._keyring_outer_aad(path, epoch)
        )
        return KEYRING_MAGIC + epoch.to_bytes(4, "big") + nonce + ct

    def _decode_keyring_blob(self, path: str, blob: bytes) -> tuple[int, dict[str, Any]]:
        if (
            not isinstance(blob, (bytes, bytearray))
            or len(blob) < 4 + 4 + 12 + 16
            or bytes(blob[:4]) != KEYRING_MAGIC
        ):
            raise WikiRefused("WIKI_INTEGRITY_FAILURE", 409)
        epoch = int.from_bytes(blob[4:8], "big")
        nonce = bytes(blob[8:20])
        ct = bytes(blob[20:])
        try:
            opened = AESGCM(self._keyring_wrap_key).decrypt(
                nonce, ct, self._keyring_outer_aad(path, epoch)
            )
            parsed = json.loads(opened.decode("utf-8"))
        except Exception as exc:
            raise WikiRefused("WIKI_INTEGRITY_FAILURE", 409) from exc
        if (
            not isinstance(parsed, dict)
            or parsed.get("format") != 2
            or parsed.get("owner") != self.owner
            or int(parsed.get("account_generation", -1)) != self.account_generation
            or parsed.get("library_id") != self.library_id
        ):
            raise WikiRefused("WIKI_INTEGRITY_FAILURE", 409)
        return epoch, parsed

    def _unwrap_snapshot_deks(
        self,
        snapshot: dict[str, Any],
        *,
        erased_pages: set[str],
        erased_epochs: dict[str, set[int]],
    ) -> tuple[dict[tuple[str, int], bytes], int]:
        aead = AESGCM(self._keyring_wrap_key)
        unwrapped: dict[tuple[str, int], bytes] = {}
        blocked = 0
        for entry in snapshot.get("entries") or ():
            if not isinstance(entry, dict):
                raise WikiRefused("WIKI_SCHEMA_INVALID", 409)
            pid = validate_page_id(entry.get("page_id"))
            ep = int(entry.get("key_epoch", 0))
            if pid in erased_pages or ep in erased_epochs.get(pid, set()):
                blocked += 1
                continue
            try:
                raw = base64.b64decode(str(entry["wrapped_b64"]), validate=True)
                if len(raw) < 12 + 16:
                    raise ValueError("wrapped DEK too short")
                dek = aead.decrypt(raw[:12], raw[12:], self._keyring_entry_aad(pid, ep))
            except Exception as exc:
                raise WikiRefused("WIKI_INTEGRITY_FAILURE", 409) from exc
            if len(dek) != 32:
                raise WikiRefused("WIKI_INTEGRITY_FAILURE", 409)
            unwrapped[(pid, ep)] = dek
        return unwrapped, blocked

    async def _collect_durable_page_tombstones(self) -> set[str]:
        paths = await self._list_all_paths("wiki/v1/tombstones")
        if not paths:
            return set()
        dead_pages: set[str] = set()
        for path in paths:
            raw, _ = await self._read_json(path)
            if raw is None:
                continue
            tb = WikiTombstone.from_mapping(raw)
            if tb.target_kind == "page":
                dead_pages.add(tb.target_id)
        return dead_pages

    async def _load_keyring_from_store(self) -> None:
        await self.check()
        path = self._keyring_path()
        raw, _ = await self.store.get_with_generation(path)
        tomb_pages = await self._collect_durable_page_tombstones()
        prior_persisted_erased: set[str] = set()

        if raw is not None:
            store_epoch, snap = self._decode_keyring_blob(path, raw)
            prior_persisted_erased = {str(p) for p in (snap.get("erased_pages") or ())}
            self._keyring_erased_pages.update(prior_persisted_erased)
            raw_erased_epochs = snap.get("erased_epochs") or {}
            if isinstance(raw_erased_epochs, dict):
                for pid, eps in raw_erased_epochs.items():
                    self._keyring_erased_epochs.setdefault(str(pid), set()).update(
                        int(e) for e in (eps or ())
                    )
            self._keyring_erased_pages.update(tomb_pages)
            unwrapped, _ = self._unwrap_snapshot_deks(
                snap,
                erased_pages=self._keyring_erased_pages,
                erased_epochs=self._keyring_erased_epochs,
            )
            self._keyring_deks.update(unwrapped)
            raw_page_epochs = snap.get("page_epochs") or {}
            if isinstance(raw_page_epochs, dict):
                for pid, ep in raw_page_epochs.items():
                    spid = str(pid)
                    if spid not in self._keyring_erased_pages:
                        self._keyring_page_epochs[spid] = max(
                            self._keyring_page_epochs.get(spid, 0), int(ep)
                        )
            self._keyring_epoch = max(self._keyring_epoch, store_epoch)
        else:
            self._keyring_erased_pages.update(tomb_pages)

        self._purge_erased_slots_in_memory()
        self._keyring_loaded = True
        if tomb_pages and not tomb_pages.issubset(prior_persisted_erased):
            await self._persist_keyring(bump_epoch=True)

    async def _persist_keyring(self, *, bump_epoch: bool = True) -> int:
        await self.check()
        path = self._keyring_path()
        existing_raw, existing_ver = await self.store.get_with_generation(path)
        tomb_pages = await self._collect_durable_page_tombstones()
        self._keyring_erased_pages.update(tomb_pages)

        if existing_raw is not None:
            existing_epoch, existing_snap = self._decode_keyring_blob(path, existing_raw)
            if self._keyring_epoch < existing_epoch:
                raise WikiRefused("WIKI_KEYRING_ROLLBACK_REFUSED", 409)
            for pid in existing_snap.get("erased_pages") or ():
                self._keyring_erased_pages.add(str(pid))
            raw_erased_epochs = existing_snap.get("erased_epochs") or {}
            if isinstance(raw_erased_epochs, dict):
                for pid, eps in raw_erased_epochs.items():
                    self._keyring_erased_epochs.setdefault(str(pid), set()).update(
                        int(e) for e in (eps or ())
                    )
            next_epoch = max(
                self._keyring_epoch + (1 if bump_epoch else 0),
                existing_epoch + 1,
            )
        else:
            next_epoch = max(self._keyring_epoch + (1 if bump_epoch else 0), 1)

        self._purge_erased_slots_in_memory()
        snapshot = self.export_keyring_snapshot()
        sealed = self._seal_keyring_snapshot(path, snapshot, next_epoch)
        committed = await self.store.put_if_generation(path, sealed, existing_ver)
        if committed is None:
            raise WikiRefused("WIKI_KEYRING_CAS_CONFLICT", 409)
        self._keyring_epoch = next_epoch
        self._keyring_loaded = True
        return next_epoch

    async def save_keyring_snapshot(self, snapshot: dict[str, Any]) -> int:
        """Attempt to commit an external keyring snapshot; refuses monotonic epoch rollback."""
        await self.check()
        if (
            not isinstance(snapshot, dict)
            or snapshot.get("format") != 2
            or snapshot.get("owner") != self.owner
            or int(snapshot.get("account_generation", -1)) != self.account_generation
            or snapshot.get("library_id") != self.library_id
        ):
            raise WikiRefused("WIKI_INTEGRITY_FAILURE", 409)
        snap_epoch = int(snapshot.get("keyring_epoch", 0))
        path = self._keyring_path()
        existing_raw, existing_ver = await self.store.get_with_generation(path)
        if existing_raw is not None:
            existing_epoch, existing_snap = self._decode_keyring_blob(path, existing_raw)
            if snap_epoch < existing_epoch:
                raise WikiRefused("WIKI_KEYRING_ROLLBACK_REFUSED", 409)
            erased_pages = {str(p) for p in (existing_snap.get("erased_pages") or ())}
            erased_epochs: dict[str, set[int]] = {}
            for pid, eps in (existing_snap.get("erased_epochs") or {}).items():
                erased_epochs.setdefault(str(pid), set()).update(int(e) for e in (eps or ()))
            next_epoch = max(snap_epoch, existing_epoch) + 1
        else:
            erased_pages = set()
            erased_epochs = {}
            next_epoch = max(snap_epoch, 1)

        erased_pages.update(str(p) for p in (snapshot.get("erased_pages") or ()))
        erased_pages.update(await self._collect_durable_page_tombstones())
        for pid, eps in (snapshot.get("erased_epochs") or {}).items():
            erased_epochs.setdefault(str(pid), set()).update(int(e) for e in (eps or ()))
        unwrapped, _ = self._unwrap_snapshot_deks(
            snapshot, erased_pages=erased_pages, erased_epochs=erased_epochs
        )
        self._keyring_erased_pages.update(erased_pages)
        for pid, eps in erased_epochs.items():
            self._keyring_erased_epochs.setdefault(pid, set()).update(eps)
        self._keyring_deks.update(unwrapped)
        self._purge_erased_slots_in_memory()
        self._keyring_epoch = max(self._keyring_epoch, next_epoch - 1)
        sealed = self._seal_keyring_snapshot(path, self.export_keyring_snapshot(), next_epoch)
        committed = await self.store.put_if_generation(path, sealed, existing_ver)
        if committed is None:
            raise WikiRefused("WIKI_KEYRING_CAS_CONFLICT", 409)
        self._keyring_epoch = next_epoch
        self._keyring_loaded = True
        return next_epoch

    async def reconcile_keyring_snapshot(self, snapshot: dict[str, Any]) -> dict[str, int]:
        """Merge a backup/older keyring snapshot using monotonic erase-wins semantics.

        Surviving live page keys missing locally can be recovered, while any page or epoch
        erased locally, in the store keyring, or in durable tombstones is strictly refused
        from resurrection.
        """
        await self.check()
        if (
            not isinstance(snapshot, dict)
            or snapshot.get("format") != 2
            or snapshot.get("owner") != self.owner
            or int(snapshot.get("account_generation", -1)) != self.account_generation
            or snapshot.get("library_id") != self.library_id
        ):
            raise WikiRefused("WIKI_INTEGRITY_FAILURE", 409)
        await self._load_keyring_from_store()
        snap_epoch = int(snapshot.get("keyring_epoch", 0))
        self._keyring_erased_pages.update(str(p) for p in (snapshot.get("erased_pages") or ()))
        for pid, eps in (snapshot.get("erased_epochs") or {}).items():
            self._keyring_erased_epochs.setdefault(str(pid), set()).update(
                int(e) for e in (eps or ())
            )
        self._purge_erased_slots_in_memory()

        unwrapped, blocked = self._unwrap_snapshot_deks(
            snapshot,
            erased_pages=self._keyring_erased_pages,
            erased_epochs=self._keyring_erased_epochs,
        )
        recovered = 0
        for (pid, ep), dek in unwrapped.items():
            if (pid, ep) not in self._keyring_deks:
                self._keyring_deks[(pid, ep)] = dek
                self._keyring_page_epochs[pid] = max(self._keyring_page_epochs.get(pid, 0), ep)
                recovered += 1
        self._keyring_epoch = max(self._keyring_epoch, snap_epoch)
        next_epoch = await self._persist_keyring(bump_epoch=True)
        return {
            "recovered_keys": recovered,
            "blocked_erased_keys": blocked,
            "keyring_epoch": next_epoch,
        }

    async def _ensure_page_dek_in_keyring(self, page_id: str, key_epoch: int) -> bytes:
        """Write-ahead mint or load a random-salt page DEK inside the sealed monotonic keyring."""
        validated_id = validate_page_id(page_id)
        if not self._keyring_loaded:
            await self._load_keyring_from_store()
        if self._is_epoch_erased(validated_id, key_epoch):
            raise WikiRefused("WIKI_KEY_ERASED", 410)
        slot = (validated_id, key_epoch)
        existing = self._keyring_deks.get(slot)
        if existing is not None:
            return existing

        prev_keyring_epoch = self._keyring_epoch
        prev_page_epoch = self._keyring_page_epochs.get(validated_id)
        dek = self._mint_random_page_dek(validated_id, key_epoch)
        self._keyring_deks[slot] = dek
        self._keyring_page_epochs[validated_id] = max(prev_page_epoch or 0, key_epoch)
        try:
            await self._persist_keyring(bump_epoch=True)
        except Exception:
            self._keyring_deks.pop(slot, None)
            if prev_page_epoch is None:
                self._keyring_page_epochs.pop(validated_id, None)
            else:
                self._keyring_page_epochs[validated_id] = prev_page_epoch
            self._keyring_epoch = prev_keyring_epoch
            raise
        return dek

    async def _shred_page_epochs_in_keyring(
        self, page_id: str, *, keep_epoch: int | None = None
    ) -> int:
        """Irreversibly destroy DEK slots for ``page_id`` and record erase-wins tombstones in keyring."""
        validated_id = validate_page_id(page_id)
        if not self._keyring_loaded:
            await self._load_keyring_from_store()
        shredded = 0
        dead_epochs = self._keyring_erased_epochs.setdefault(validated_id, set())
        for slot in [k for k in self._keyring_deks if k[0] == validated_id]:
            if keep_epoch is None or slot[1] != keep_epoch:
                del self._keyring_deks[slot]
                dead_epochs.add(slot[1])
                shredded += 1
        if keep_epoch is None:
            self._keyring_erased_pages.add(validated_id)
            self._keyring_page_epochs.pop(validated_id, None)
        else:
            for ep in range(keep_epoch):
                dead_epochs.add(ep)
            self._keyring_page_epochs[validated_id] = max(
                self._keyring_page_epochs.get(validated_id, 0), keep_epoch
            )
        await self._persist_keyring(bump_epoch=True)
        return shredded

    async def _resolve_head_page_key(self, head: dict[str, Any]) -> bytes:
        page_id = validate_page_id(head.get("page_id"))
        key_epoch = int(head.get("key_epoch", 0) or 0)
        key_version = int(head.get("key_version", 1) or 1)
        if not self._keyring_loaded:
            await self._load_keyring_from_store()
        if self._is_epoch_erased(page_id, key_epoch):
            raise WikiRefused("WIKI_KEY_ERASED", 410)
        if key_version >= 2:
            dek = self._keyring_deks.get((page_id, key_epoch))
            if dek is None:
                await self._load_keyring_from_store()
                if self._is_epoch_erased(page_id, key_epoch):
                    raise WikiRefused("WIKI_KEY_ERASED", 410)
                dek = self._keyring_deks.get((page_id, key_epoch))
            if dek is None:
                raise WikiRefused("WIKI_KEY_ERASED", 410)
            return dek
        return self._head_key(head)

    async def _resolve_spec_page_key(self, spec: dict[str, Any]) -> bytes:
        page_id = validate_page_id(spec.get("page_id"))
        key_version = int(spec.get("key_version", 1) or 1)
        key_epoch = int(spec.get("key_epoch", 0) or 0)
        if key_version >= 2:
            if not self._keyring_loaded:
                await self._load_keyring_from_store()
            if self._is_epoch_erased(page_id, key_epoch):
                raise WikiRefused("WIKI_KEY_ERASED", 410)
            dek = self._keyring_deks.get((page_id, key_epoch))
            if dek is None:
                await self._load_keyring_from_store()
                dek = self._keyring_deks.get((page_id, key_epoch))
            if dek is None:
                raise WikiRefused("WIKI_KEY_ERASED", 410)
            return dek
        return self._head_key(spec)

    def _opaque(self, label: str) -> str:
        return hmac.new(self._names_key, label.encode("utf-8"), hashlib.sha256).hexdigest()

    def _head_path(self, page_id: str) -> str:
        return f"wiki/v1/heads/{self._opaque('head:' + validate_page_id(page_id))}.bin"

    def _make_revision_id(self, page_id: str, revision: int, commit_token: str) -> str:
        if type(revision) is not int or revision < 1:
            raise WikiRefused("WIKI_SCHEMA_INVALID", 400)
        return self._opaque(f"rev_id:{validate_page_id(page_id)}:{revision}:{commit_token}")[:32]

    def _revision_path(self, revision_id: str) -> str:
        if not isinstance(revision_id, str) or len(revision_id) != 32:
            raise WikiRefused("WIKI_SCHEMA_INVALID", 400)
        return f"wiki/v1/revisions/{self._opaque('revision_blob:' + revision_id)}.bin"

    def _source_path(self, source_id: str) -> str:
        return f"wiki/v1/sources/{self._opaque('source:' + validate_source_id(source_id))}.bin"

    def _batch_path(self, batch_id: str) -> str:
        return f"wiki/v1/batches/{self._opaque('batch:' + validate_batch_id(batch_id))}.bin"

    def _index_path(self, name: str) -> str:
        return f"wiki/v1/indexes/{self._opaque('index:' + name)}.bin"

    def _hot_digest_path(self) -> str:
        return "wiki/v1/root/hot.md.enc"

    def _capture_checkpoint_path(self) -> str:
        return "wiki/v1/checkpoints/capture.json.enc"

    def _named_checkpoint_path(self, name: str) -> str:
        clean = str(name or "").strip()
        if (
            not clean
            or len(clean) > 64
            or not all(ch.isalnum() or ch in {"_", "-"} for ch in clean)
        ):
            raise WikiRefused("WIKI_SCHEMA_INVALID", 400)
        return f"wiki/v1/checkpoints/{self._opaque('checkpoint:' + clean)}.bin"

    def _tombstone_path(self, tombstone_id: str) -> str:
        return f"wiki/v1/tombstones/{self._opaque('tombstone:' + validate_tombstone_id(tombstone_id))}.bin"

    def _receipt_path(self, receipt_id: str) -> str:
        return f"wiki/v1/receipts/{self._opaque('receipt:' + validate_projection_receipt_id(receipt_id))}.bin"

    def _seal(self, path: str, plaintext: bytes, *, key: bytes | None = None) -> bytes:
        nonce = secrets.token_bytes(12)
        aad = _aad_bytes(
            owner=self.owner,
            account_generation=self.account_generation,
            library_id=self.library_id,
            path=path,
        )
        return nonce + AESGCM(key or self._enc_key).encrypt(nonce, plaintext, aad)

    def _open(self, path: str, ciphertext: bytes, *, key: bytes | None = None) -> bytes:
        if len(ciphertext) < 28:
            raise WikiRefused("WIKI_INTEGRITY_FAILURE", 409)
        aad = _aad_bytes(
            owner=self.owner,
            account_generation=self.account_generation,
            library_id=self.library_id,
            path=path,
        )
        try:
            return AESGCM(key or self._enc_key).decrypt(ciphertext[:12], ciphertext[12:], aad)
        except Exception as exc:
            raise WikiRefused("WIKI_INTEGRITY_FAILURE", 409) from exc

    async def _read_json(
        self, path: str, *, key: bytes | None = None
    ) -> tuple[dict[str, Any] | None, ObjectVersion]:
        await self.check()
        raw, generation = await self.store.get_with_generation(path)
        if raw is None:
            return None, generation
        await self.check()
        try:
            decoded = json.loads(self._open(path, raw, key=key).decode("utf-8"))
        except WikiRefused:
            raise
        except (ValueError, UnicodeDecodeError) as exc:
            raise WikiRefused("WIKI_SCHEMA_INVALID", 409) from exc
        if not isinstance(decoded, dict) or decoded.get("format") != 1:
            raise WikiRefused("WIKI_SCHEMA_INVALID", 409)
        return decoded, generation

    async def _write_json(
        self,
        path: str,
        payload: dict[str, Any],
        expected: ObjectVersion,
        *,
        key: bytes | None = None,
    ) -> ObjectVersion:
        await self.check()
        encoded = json.dumps(
            {"format": 1, **payload},
            sort_keys=True,
            separators=(",", ":"),
            ensure_ascii=False,
        ).encode("utf-8")
        new_gen = await self.store.put_if_generation(
            path, self._seal(path, encoded, key=key), expected
        )
        if new_gen is None:
            raise WikiRefused("WIKI_REVISION_CONFLICT", 409)
        return new_gen

    async def _list_all_paths(self, prefix: str) -> list[str]:
        await self.check()
        paths: list[str] = []
        cursor = ""
        while True:
            try:
                names, cursor = await self.store.list_page(prefix, cursor=cursor, limit=100)
            except FileNotFoundError:
                return paths
            paths.extend(names)
            if not cursor:
                return paths

    async def _write_immutable_revision(
        self, page: WikiPageRevision, *, revision_id: str, page_key: bytes
    ) -> str:
        path = self._revision_path(revision_id)
        await self.check()
        serialized = json.dumps(
            page.to_storage_dict(),
            sort_keys=True,
            separators=(",", ":"),
            ensure_ascii=False,
        ).encode("utf-8")
        sealed = self._seal(path, serialized, key=page_key)
        written = await self.store.put_if_generation(path, sealed, ABSENT)
        if written is None:
            existing_raw, _ = await self.store.get_with_generation(path)
            if existing_raw is None:
                raise WikiRefused("WIKI_REVISION_CONFLICT", 409)
            existing_page = open_revision_with_page_key(
                existing_raw,
                page_content_key=page_key,
                owner=self.owner,
                account_generation=self.account_generation,
                library_id=self.library_id,
                path=path,
            )
            if existing_page.content_sha256() != page.content_sha256():
                raise WikiRefused("WIKI_IDEMPOTENCY_CONFLICT", 409)
        return path

    async def _read_revision_with_key(
        self, revision_id: str, *, page_key: bytes
    ) -> WikiPageRevision:
        await self.check()
        path = self._revision_path(revision_id)
        raw, _ = await self.store.get_with_generation(path)
        if raw is None:
            raise WikiRefused("WIKI_NOT_FOUND", 404)
        await self.check()
        return open_revision_with_page_key(
            raw,
            page_content_key=page_key,
            owner=self.owner,
            account_generation=self.account_generation,
            library_id=self.library_id,
            path=path,
        )

    @staticmethod
    def _head_key(head: dict[str, Any]) -> bytes:
        try:
            key = base64.b64decode(str(head["content_key_b64"]), validate=True)
        except Exception as exc:
            raise WikiRefused("WIKI_SCHEMA_INVALID", 409) from exc
        if len(key) != 32:
            raise WikiRefused("WIKI_SCHEMA_INVALID", 409)
        return key

    @staticmethod
    def _revision_id_for(head: dict[str, Any], revision: int) -> str:
        rev_map = head.get("revision_ids")
        if not isinstance(rev_map, dict):
            raise WikiRefused("WIKI_SCHEMA_INVALID", 409)
        rev_id = rev_map.get(str(revision))
        if not isinstance(rev_id, str) or len(rev_id) != 32:
            raise WikiRefused("WIKI_NOT_FOUND", 404)
        return rev_id

    async def _resolve_effective_head(
        self, head: dict[str, Any]
    ) -> tuple[dict[str, Any] | None, str | None]:
        """Resolve staged two-phase batch state without ever exposing half-committed mixes."""
        staged = head.get("staged")
        if not isinstance(staged, dict):
            if int(head.get("revision", 0)) < 1:
                return None, None
            return head, None

        batch_id = validate_batch_id(staged.get("batch_id"))
        batch, _ = await self._read_json(self._batch_path(batch_id))
        state = batch.get("state") if batch else "aborted"
        if state in {"committed", "finalized"}:
            promoted = dict(head)
            rev_ids = dict(head.get("revision_ids") or {})
            rev_ids[str(int(staged["target_revision"]))] = str(staged["target_revision_id"])
            promoted.update(
                revision=int(staged["target_revision"]),
                title=str(staged["title"]),
                folder=str(staged["folder"]),
                tldr=str(staged.get("tldr") or head.get("tldr") or ""),
                status_as_of=str(staged["status_as_of"]),
                updated_at=int(staged["updated_at"]),
                last_batch_id=batch_id,
                revision_ids=rev_ids,
            )
            promoted.pop("staged", None)
            return promoted, None
        if state == "committing":
            if int(head.get("revision", 0)) < 1:
                return None, batch_id
            return head, batch_id
        # Aborted batch: fall back cleanly to prior committed revision.
        if int(head.get("revision", 0)) < 1:
            return None, None
        clean = dict(head)
        clean.pop("staged", None)
        return clean, None

    @staticmethod
    def _lookup_idempotent_commit(
        head: dict[str, Any], *, idempotency_key: str, fingerprint: str
    ) -> int | None:
        for entry in head.get("recent_commits", []):
            if entry.get("idempotency_key") == idempotency_key:
                if entry.get("fingerprint") != fingerprint:
                    raise WikiRefused("WIKI_IDEMPOTENCY_CONFLICT", 409)
                return int(entry["revision"])
        return None

    async def _refresh_indexes_for_page(self, page: WikiPageRevision) -> None:
        for index_name, cls in (
            ("backlinks", BacklinkGraph),
            ("lexical", LexicalSearchIndex),
            ("claims", ClaimIndex),
        ):
            path = self._index_path(index_name)
            for _ in range(4):
                existing, gen = await self._read_json(path)
                instance = cls.from_dict(existing) if existing is not None else cls()
                instance.upsert_page(page)
                payload = instance.to_dict()
                payload.pop("format", None)
                try:
                    await self._write_json(path, payload, gen)
                    break
                except WikiRefused as exc:
                    if exc.code != "WIKI_REVISION_CONFLICT":
                        raise

    async def register_source(
        self, source: dict[str, Any] | WikiSourceRef, *, idempotency_key: str
    ) -> dict[str, Any]:
        validate_idempotency_key(idempotency_key)
        parsed = source if isinstance(source, WikiSourceRef) else WikiSourceRef.from_mapping(source)
        path = self._source_path(parsed.source_id)
        existing, _ = await self._read_json(path)
        if existing is not None:
            stored = WikiSourceRef.from_mapping(existing)
            if stored != parsed:
                raise WikiRefused("WIKI_IDEMPOTENCY_CONFLICT", 409)
            return stored.to_dict()
        await self._write_json(path, parsed.to_dict(), ABSENT)
        return parsed.to_dict()

    async def get_source(self, source_id: str) -> dict[str, Any]:
        existing, _ = await self._read_json(self._source_path(source_id))
        if existing is None:
            raise WikiRefused("WIKI_NOT_FOUND", 404)
        return WikiSourceRef.from_mapping(existing).to_dict()

    async def create_page(
        self,
        *,
        title: str,
        idempotency_key: str,
        folder: str = "root",
        tldr: str = "",
        status_as_of: str = "2026-01-01",
        body: str = "",
        claims: list[dict[str, Any]] | tuple[dict[str, Any], ...] = (),
        links: list[dict[str, Any]] | tuple[dict[str, Any], ...] = (),
        source_ids: list[str] | tuple[str, ...] = (),
        page_id: str | None = None,
    ) -> dict[str, Any]:
        idem = validate_idempotency_key(idempotency_key)
        resolved_id = (
            validate_page_id(page_id)
            if page_id is not None
            else f"wpg_{self._opaque('create_page:' + idem)[:16]}"
        )
        fingerprint = canonical_request_fingerprint(
            {
                "op": "create_page",
                "page_id": resolved_id,
                "title": title,
                "folder": folder,
                "tldr": tldr,
                "status_as_of": status_as_of,
                "body": body,
                "claims": list(claims),
                "links": list(links),
                "source_ids": list(source_ids),
            }
        )
        head_path = self._head_path(resolved_id)
        existing_head, _ = await self._read_json(head_path)
        if existing_head is not None:
            replay_rev = self._lookup_idempotent_commit(
                existing_head, idempotency_key=idem, fingerprint=fingerprint
            )
            if replay_rev is not None:
                return await self.read_page(resolved_id, revision=replay_rev)
            raise WikiRefused("WIKI_REVISION_CONFLICT", 409)

        use_v2_keyring = self.write_v2_keyring
        now_ms = int(time.time() * 1000)
        if use_v2_keyring:
            page_key = await self._ensure_page_dek_in_keyring(resolved_id, 0)
        else:
            if not self._keyring_loaded:
                await self._load_keyring_from_store()
            if self._is_epoch_erased(resolved_id, 0):
                raise WikiRefused("WIKI_KEY_ERASED", 410)
            page_key = self._derive_legacy_v1_page_content_key(resolved_id, 0)
        rev_id = self._make_revision_id(resolved_id, 1, idem)
        rev_path = self._revision_path(rev_id)
        existing_rev_bytes, _ = await self.store.get_with_generation(rev_path)
        if existing_rev_bytes is not None:
            prior_rev = open_revision_with_page_key(
                existing_rev_bytes,
                page_content_key=page_key,
                owner=self.owner,
                account_generation=self.account_generation,
                library_id=self.library_id,
                path=rev_path,
            )
            now_ms = prior_rev.updated_at

        revision_doc = WikiPageRevision.build(
            page_id=resolved_id,
            revision=1,
            title=title,
            folder=folder,
            tldr=tldr,
            status_as_of=status_as_of,
            body=body,
            claims=list(claims),
            links=list(links),
            source_ids=list(source_ids),
            updated_at=now_ms,
        )
        await self._write_immutable_revision(revision_doc, revision_id=rev_id, page_key=page_key)

        head_doc: dict[str, Any] = {
            "page_id": resolved_id,
            "revision": 1,
            "title": revision_doc.title,
            "folder": revision_doc.folder,
            "tldr": revision_doc.tldr,
            "status_as_of": revision_doc.status_as_of,
            "updated_at": now_ms,
            "state": "ready",
            "key_version": 2 if use_v2_keyring else 1,
            "key_epoch": 0,
            "revision_ids": {"1": rev_id},
            "recent_commits": [
                {
                    "idempotency_key": idem,
                    "fingerprint": fingerprint,
                    "base_revision": 0,
                    "revision": 1,
                }
            ],
        }
        if not use_v2_keyring:
            head_doc["content_key_b64"] = base64.b64encode(page_key).decode("ascii")
        await self._write_json(head_path, head_doc, ABSENT)
        await self._refresh_indexes_for_page(revision_doc)
        return revision_doc.to_public_dict()

    async def read_page(
        self,
        page_id: str,
        *,
        revision: int | None = None,
        require_settled: bool = False,
    ) -> dict[str, Any]:
        validated_id = validate_page_id(page_id)
        if not self._keyring_loaded:
            await self._load_keyring_from_store()
        if validated_id in self._keyring_erased_pages:
            raise WikiRefused("WIKI_KEY_ERASED", 410)
        raw_head, _ = await self._read_json(self._head_path(validated_id))
        if raw_head is None:
            raise WikiRefused("WIKI_NOT_FOUND", 404)
        effective_head, pending_batch_id = await self._resolve_effective_head(raw_head)
        if require_settled and pending_batch_id is not None:
            raise WikiRefused("WIKI_BATCH_INCOMPLETE", 409)
        if effective_head is None:
            if pending_batch_id is not None:
                raise WikiRefused("WIKI_BATCH_INCOMPLETE", 409)
            raise WikiRefused("WIKI_NOT_FOUND", 404)
        if effective_head.get("state") == "trashed":
            raise WikiRefused("WIKI_NOT_FOUND", 404)

        target_rev = int(effective_head["revision"]) if revision is None else revision
        if (
            type(target_rev) is not int
            or target_rev < 1
            or target_rev > int(effective_head["revision"])
        ):
            raise WikiRefused("WIKI_NOT_FOUND", 404)
        page_key = await self._resolve_head_page_key(effective_head)
        rev_id = self._revision_id_for(effective_head, target_rev)
        page = await self._read_revision_with_key(rev_id, page_key=page_key)
        return page.to_public_dict(pending_batch_id=pending_batch_id)

    async def export_narrow_page_key(self, page_id: str) -> tuple[bytes, str]:
        """Return (page_content_key, revision_object_path) for isolated custody tests/shares."""
        validated_id = validate_page_id(page_id)
        raw_head, _ = await self._read_json(self._head_path(validated_id))
        if raw_head is None:
            raise WikiRefused("WIKI_NOT_FOUND", 404)
        effective_head, _ = await self._resolve_effective_head(raw_head)
        if effective_head is None:
            raise WikiRefused("WIKI_NOT_FOUND", 404)
        rev = int(effective_head["revision"])
        rev_id = self._revision_id_for(effective_head, rev)
        return await self._resolve_head_page_key(effective_head), self._revision_path(rev_id)

    async def edit_page(
        self,
        page_id: str,
        *,
        expected_revision: int,
        idempotency_key: str,
        title: str | None = None,
        folder: str | None = None,
        tldr: str | None = None,
        status_as_of: str | None = None,
        body: str | None = None,
        claims: list[dict[str, Any]] | None = None,
        links: list[dict[str, Any]] | None = None,
        source_ids: list[str] | None = None,
        _fingerprint_override: str | None = None,
    ) -> dict[str, Any]:
        validated_id = validate_page_id(page_id)
        idem = validate_idempotency_key(idempotency_key)
        if type(expected_revision) is not int or expected_revision < 1:
            raise WikiRefused("WIKI_SCHEMA_INVALID", 400)

        fingerprint = _fingerprint_override or canonical_request_fingerprint(
            {
                "op": "edit_page",
                "page_id": validated_id,
                "expected_revision": expected_revision,
                "title": title,
                "folder": folder,
                "tldr": tldr,
                "status_as_of": status_as_of,
                "body": body,
                "claims": claims,
                "links": links,
                "source_ids": source_ids,
            }
        )
        head_path = self._head_path(validated_id)
        raw_head, head_gen = await self._read_json(head_path)
        if raw_head is None:
            raise WikiRefused("WIKI_NOT_FOUND", 404)

        replay_rev = self._lookup_idempotent_commit(
            raw_head, idempotency_key=idem, fingerprint=fingerprint
        )
        if replay_rev is not None:
            return await self.read_page(validated_id, revision=replay_rev)

        effective_head, pending_batch_id = await self._resolve_effective_head(raw_head)
        if pending_batch_id is not None:
            raise WikiRefused("WIKI_BATCH_INCOMPLETE", 409)
        if effective_head is None or effective_head.get("state") == "trashed":
            raise WikiRefused("WIKI_NOT_FOUND", 404)
        if int(effective_head["revision"]) != expected_revision:
            raise WikiRefused("WIKI_REVISION_CONFLICT", 409)

        page_key = await self._resolve_head_page_key(effective_head)
        current_rev_id = self._revision_id_for(effective_head, expected_revision)
        current_doc = await self._read_revision_with_key(current_rev_id, page_key=page_key)
        target_rev = expected_revision + 1
        now_ms = max(int(time.time() * 1000), current_doc.updated_at + 1)

        rev_id = self._make_revision_id(validated_id, target_rev, idem)
        rev_path = self._revision_path(rev_id)
        existing_rev_bytes, _ = await self.store.get_with_generation(rev_path)
        if existing_rev_bytes is not None:
            prior_attempt = open_revision_with_page_key(
                existing_rev_bytes,
                page_content_key=page_key,
                owner=self.owner,
                account_generation=self.account_generation,
                library_id=self.library_id,
                path=rev_path,
            )
            now_ms = prior_attempt.updated_at

        next_doc = WikiPageRevision.build(
            page_id=validated_id,
            revision=target_rev,
            title=current_doc.title if title is None else title,
            folder=current_doc.folder if folder is None else folder,
            tldr=current_doc.tldr if tldr is None else tldr,
            status_as_of=current_doc.status_as_of if status_as_of is None else status_as_of,
            body=current_doc.body if body is None else body,
            claims=current_doc.claims if claims is None else list(claims),
            links=current_doc.links if links is None else list(links),
            source_ids=list(current_doc.source_ids) if source_ids is None else source_ids,
            updated_at=now_ms,
        )
        await self._write_immutable_revision(next_doc, revision_id=rev_id, page_key=page_key)

        commits = list(effective_head.get("recent_commits", []))
        commits.append(
            {
                "idempotency_key": idem,
                "fingerprint": fingerprint,
                "base_revision": expected_revision,
                "revision": target_rev,
            }
        )
        rev_ids = dict(effective_head.get("revision_ids") or {})
        rev_ids[str(target_rev)] = rev_id
        next_head = {
            **effective_head,
            "revision": target_rev,
            "title": next_doc.title,
            "folder": next_doc.folder,
            "tldr": next_doc.tldr,
            "status_as_of": next_doc.status_as_of,
            "updated_at": now_ms,
            "revision_ids": rev_ids,
            "recent_commits": commits[-16:],
        }
        next_head.pop("staged", None)
        await self._write_json(head_path, next_head, head_gen)
        await self._refresh_indexes_for_page(next_doc)
        return next_doc.to_public_dict()

    async def edit_section(
        self,
        page_id: str,
        *,
        heading: str,
        content: str | None,
        expected_revision: int,
        idempotency_key: str,
        level: int = 2,
        create_if_missing: bool = True,
        status_as_of: str | None = None,
    ) -> dict[str, Any]:
        validated_id = validate_page_id(page_id)
        idem = validate_idempotency_key(idempotency_key)
        fingerprint = canonical_request_fingerprint(
            {
                "op": "edit_section",
                "page_id": validated_id,
                "expected_revision": expected_revision,
                "heading": heading,
                "content": content,
                "level": level,
                "create_if_missing": create_if_missing,
                "status_as_of": status_as_of,
            }
        )
        raw_head, _ = await self._read_json(self._head_path(validated_id))
        if raw_head is None:
            raise WikiRefused("WIKI_NOT_FOUND", 404)
        replay_rev = self._lookup_idempotent_commit(
            raw_head, idempotency_key=idem, fingerprint=fingerprint
        )
        if replay_rev is not None:
            return await self.read_page(validated_id, revision=replay_rev)

        current = await self.read_page(validated_id, require_settled=True)
        if int(current["revision"]) != expected_revision:
            raise WikiRefused("WIKI_REVISION_CONFLICT", 409)
        updated_body = replace_markdown_section(
            current["body"],
            heading=heading,
            content=content,
            level=level,
            create_if_missing=create_if_missing,
        )
        return await self.edit_page(
            validated_id,
            expected_revision=expected_revision,
            idempotency_key=idem,
            body=updated_body,
            status_as_of=status_as_of,
            _fingerprint_override=fingerprint,
        )

    async def rename_page(
        self,
        page_id: str,
        *,
        title: str,
        expected_revision: int,
        idempotency_key: str,
    ) -> dict[str, Any]:
        return await self.edit_page(
            page_id,
            expected_revision=expected_revision,
            idempotency_key=idempotency_key,
            title=validate_title(title),
        )

    async def move_page(
        self,
        page_id: str,
        *,
        folder: str,
        expected_revision: int,
        idempotency_key: str,
    ) -> dict[str, Any]:
        return await self.edit_page(
            page_id,
            expected_revision=expected_revision,
            idempotency_key=idempotency_key,
            folder=validate_folder(folder),
        )

    async def list_pages(self, *, folder: str | None = None) -> list[dict[str, Any]]:
        import asyncio

        normalized_folder = None if folder is None else validate_folder(folder)
        if not self._keyring_loaded:
            await self._load_keyring_from_store()
        paths = await self._list_all_paths("wiki/v1/heads")
        if not paths:
            return []
        sem = asyncio.Semaphore(8)

        async def _load_entry(path: str) -> dict[str, Any] | None:
            async with sem:
                raw_head, _ = await self._read_json(path)
                if raw_head is None:
                    return None
                effective_head, pending_batch_id = await self._resolve_effective_head(raw_head)
            if effective_head is None or effective_head.get("state") == "trashed":
                return None
            if str(effective_head.get("page_id") or "") in self._keyring_erased_pages:
                return None
            if normalized_folder is not None and effective_head.get("folder") != normalized_folder:
                return None
            item: dict[str, Any] = {
                "page_id": effective_head["page_id"],
                "revision": int(effective_head["revision"]),
                "title": effective_head["title"],
                "folder": effective_head["folder"],
                "tldr": str(effective_head.get("tldr") or ""),
                "status_as_of": effective_head["status_as_of"],
                "updated_at": int(effective_head["updated_at"]),
            }
            if pending_batch_id is not None:
                item["pending_batch_id"] = pending_batch_id
            return item

        loaded = await asyncio.gather(*(_load_entry(path) for path in paths))
        entries = [item for item in loaded if item is not None]
        entries.sort(key=lambda item: item["page_id"])
        return entries

    async def commit_synthesis_batch(
        self,
        *,
        items: list[dict[str, Any]],
        idempotency_key: str,
        _fail_after_staged_count: int | None = None,
        _fail_after_commit_flip: bool = False,
    ) -> dict[str, Any]:
        """Atomically stage and commit a multi-page synthesis batch with crash recovery."""
        idem = validate_idempotency_key(idempotency_key)
        if not isinstance(items, list) or not 1 <= len(items) <= MAX_BATCH_PAGES:
            raise WikiRefused("WIKI_SCHEMA_INVALID", 400)

        batch_id = f"wbt_{self._opaque('batch:' + idem)[:16]}"
        fingerprint = canonical_request_fingerprint({"op": "synthesis_batch", "items": items})
        batch_path = self._batch_path(batch_id)
        existing_batch, _ = await self._read_json(batch_path)
        if existing_batch is not None:
            if existing_batch.get("fingerprint") != fingerprint:
                raise WikiRefused("WIKI_IDEMPOTENCY_CONFLICT", 409)
            if existing_batch.get("state") == "finalized":
                return self._public_batch(existing_batch)
            return await self.recover_batch(batch_id)

        prepared_specs: list[dict[str, Any]] = []
        seen_pages: set[str] = set()
        now_ms = int(time.time() * 1000)

        for index, raw_item in enumerate(items):
            if not isinstance(raw_item, dict):
                raise WikiRefused("WIKI_SCHEMA_INVALID", 400)
            expected_rev = raw_item.get("expected_revision")
            if type(expected_rev) is not int or expected_rev < 0:
                raise WikiRefused("WIKI_SCHEMA_INVALID", 400)

            page_id = (
                validate_page_id(raw_item["page_id"])
                if raw_item.get("page_id") is not None
                else f"wpg_{self._opaque(f'batch_page:{idem}:{index}')[:16]}"
            )
            if page_id in seen_pages:
                raise WikiRefused("WIKI_SCHEMA_INVALID", 400)
            seen_pages.add(page_id)

            head_path = self._head_path(page_id)
            raw_head, _ = await self._read_json(head_path)
            if expected_rev == 0:
                if raw_head is not None:
                    effective_existing, pending_id = await self._resolve_effective_head(raw_head)
                    if pending_id is not None:
                        raise WikiRefused("WIKI_BATCH_INCOMPLETE", 409)
                    if effective_existing is not None:
                        raise WikiRefused("WIKI_REVISION_CONFLICT", 409)
                if self.write_v2_keyring:
                    page_key = await self._ensure_page_dek_in_keyring(page_id, 0)
                    spec_key_version = 2
                    spec_key_epoch = 0
                    spec_legacy_key_b64: str | None = None
                else:
                    if not self._keyring_loaded:
                        await self._load_keyring_from_store()
                    if self._is_epoch_erased(page_id, 0):
                        raise WikiRefused("WIKI_KEY_ERASED", 410)
                    page_key = self._derive_legacy_v1_page_content_key(page_id, 0)
                    spec_key_version = 1
                    spec_key_epoch = 0
                    spec_legacy_key_b64 = base64.b64encode(page_key).decode("ascii")
                target_doc = WikiPageRevision.build(
                    page_id=page_id,
                    revision=1,
                    title=raw_item.get("title", ""),
                    folder=raw_item.get("folder", "root"),
                    tldr=raw_item.get("tldr", ""),
                    status_as_of=raw_item.get("status_as_of", "2026-01-01"),
                    body=raw_item.get("body", ""),
                    claims=raw_item.get("claims", []),
                    links=raw_item.get("links", []),
                    source_ids=raw_item.get("source_ids", []),
                    updated_at=now_ms + index,
                )
            else:
                if raw_head is None:
                    raise WikiRefused("WIKI_NOT_FOUND", 404)
                effective_existing, pending_id = await self._resolve_effective_head(raw_head)
                if pending_id is not None:
                    raise WikiRefused("WIKI_BATCH_INCOMPLETE", 409)
                if effective_existing is None or effective_existing.get("state") == "trashed":
                    raise WikiRefused("WIKI_NOT_FOUND", 404)
                if int(effective_existing["revision"]) != expected_rev:
                    raise WikiRefused("WIKI_REVISION_CONFLICT", 409)
                page_key = await self._resolve_head_page_key(effective_existing)
                spec_key_version = int(effective_existing.get("key_version", 1) or 1)
                spec_key_epoch = int(effective_existing.get("key_epoch", 0) or 0)
                spec_legacy_key_b64 = (
                    base64.b64encode(page_key).decode("ascii") if spec_key_version < 2 else None
                )
                current_rev_id = self._revision_id_for(effective_existing, expected_rev)
                current_doc = await self._read_revision_with_key(current_rev_id, page_key=page_key)
                target_doc = WikiPageRevision.build(
                    page_id=page_id,
                    revision=expected_rev + 1,
                    title=current_doc.title if "title" not in raw_item else raw_item["title"],
                    folder=current_doc.folder if "folder" not in raw_item else raw_item["folder"],
                    tldr=current_doc.tldr if "tldr" not in raw_item else raw_item["tldr"],
                    status_as_of=(
                        current_doc.status_as_of
                        if "status_as_of" not in raw_item
                        else raw_item["status_as_of"]
                    ),
                    body=current_doc.body if "body" not in raw_item else raw_item["body"],
                    claims=(
                        [claim.to_dict() for claim in current_doc.claims]
                        if "claims" not in raw_item
                        else raw_item["claims"]
                    ),
                    links=(
                        [edge.to_dict() for edge in current_doc.links]
                        if "links" not in raw_item
                        else raw_item["links"]
                    ),
                    source_ids=(
                        list(current_doc.source_ids)
                        if "source_ids" not in raw_item
                        else raw_item["source_ids"]
                    ),
                    updated_at=max(now_ms + index, current_doc.updated_at + 1),
                )

            target_rev_id = self._make_revision_id(
                page_id, target_doc.revision, f"{batch_id}:{index}"
            )
            await self._write_immutable_revision(
                target_doc, revision_id=target_rev_id, page_key=page_key
            )
            spec_entry: dict[str, Any] = {
                "page_id": page_id,
                "base_revision": expected_rev,
                "target_revision": target_doc.revision,
                "target_revision_id": target_rev_id,
                "title": target_doc.title,
                "folder": target_doc.folder,
                "tldr": target_doc.tldr,
                "status_as_of": target_doc.status_as_of,
                "updated_at": target_doc.updated_at,
                "content_sha256": target_doc.content_sha256(),
                "key_version": spec_key_version,
                "key_epoch": spec_key_epoch,
            }
            if spec_legacy_key_b64 is not None:
                spec_entry["content_key_b64"] = spec_legacy_key_b64
            prepared_specs.append(spec_entry)

        batch_record = {
            "batch_id": batch_id,
            "idempotency_key": idem,
            "fingerprint": fingerprint,
            "state": "committing",
            "created_at": now_ms,
            "items": prepared_specs,
        }
        await self._write_json(batch_path, batch_record, ABSENT)
        return await self._drive_batch(
            batch_id,
            fail_after_staged_count=_fail_after_staged_count,
            fail_after_commit_flip=_fail_after_commit_flip,
        )

    async def _drive_batch(
        self,
        batch_id: str,
        *,
        fail_after_staged_count: int | None = None,
        fail_after_commit_flip: bool = False,
    ) -> dict[str, Any]:
        batch_path = self._batch_path(batch_id)
        batch, batch_gen = await self._read_json(batch_path)
        if batch is None:
            raise WikiRefused("WIKI_NOT_FOUND", 404)

        state = batch.get("state")
        if state in {"finalized", "aborted"}:
            return self._public_batch(batch)

        if state == "committing":
            staged_count = 0
            for spec in batch["items"]:
                page_id = spec["page_id"]
                head_path = self._head_path(page_id)
                raw_head, head_gen = await self._read_json(head_path)
                already_staged_here = (
                    isinstance(raw_head, dict)
                    and isinstance(raw_head.get("staged"), dict)
                    and raw_head["staged"].get("batch_id") == batch_id
                )
                if not already_staged_here:
                    staged_payload = {
                        "batch_id": batch_id,
                        "target_revision": spec["target_revision"],
                        "target_revision_id": spec["target_revision_id"],
                        "title": spec["title"],
                        "folder": spec["folder"],
                        "status_as_of": spec["status_as_of"],
                        "updated_at": spec["updated_at"],
                    }
                    try:
                        if int(spec["base_revision"]) == 0:
                            if raw_head is not None and int(raw_head.get("revision", 0)) >= 1:
                                raise WikiRefused("WIKI_REVISION_CONFLICT", 409)
                            default_key_version = 1 if spec.get("content_key_b64") else 2
                            staging_head: dict[str, Any] = {
                                "page_id": page_id,
                                "revision": 0,
                                "title": spec["title"],
                                "folder": spec["folder"],
                                "tldr": str(spec.get("tldr") or ""),
                                "status_as_of": spec["status_as_of"],
                                "updated_at": spec["updated_at"],
                                "state": "ready",
                                "key_version": int(
                                    spec.get("key_version", default_key_version)
                                    or default_key_version
                                ),
                                "key_epoch": int(spec.get("key_epoch", 0) or 0),
                                "revision_ids": {},
                                "recent_commits": [],
                                "staged": staged_payload,
                            }
                            if spec.get("content_key_b64"):
                                staging_head["content_key_b64"] = spec["content_key_b64"]
                            await self._write_json(
                                head_path, staging_head, ABSENT if raw_head is None else head_gen
                            )
                        else:
                            if raw_head is None:
                                raise WikiRefused("WIKI_REVISION_CONFLICT", 409)
                            effective_head, other_pending = await self._resolve_effective_head(
                                raw_head
                            )
                            if other_pending is not None and other_pending != batch_id:
                                raise WikiRefused("WIKI_REVISION_CONFLICT", 409)
                            if effective_head is None or int(effective_head["revision"]) != int(
                                spec["base_revision"]
                            ):
                                raise WikiRefused("WIKI_REVISION_CONFLICT", 409)
                            staging_head = {**effective_head, "staged": staged_payload}
                            await self._write_json(head_path, staging_head, head_gen)
                    except WikiRefused as exc:
                        if exc.code == "WIKI_REVISION_CONFLICT":
                            aborted = {**batch, "state": "aborted"}
                            aborted.pop("format", None)
                            await self._write_json(batch_path, aborted, batch_gen)
                            await self._cleanup_aborted_batch(aborted)
                            raise
                        raise
                staged_count += 1
                if fail_after_staged_count is not None and staged_count >= fail_after_staged_count:
                    raise RuntimeError("simulated_synthesis_interruption_during_staging")

            committed = {**batch, "state": "committed"}
            committed.pop("format", None)
            batch_gen = await self._write_json(batch_path, committed, batch_gen)
            batch = {"format": 1, **committed}
            if fail_after_commit_flip:
                raise RuntimeError("simulated_synthesis_interruption_after_commit")

        # Finalize committed heads and refresh derived indexes.
        for spec in batch["items"]:
            page_id = spec["page_id"]
            head_path = self._head_path(page_id)
            raw_head, head_gen = await self._read_json(head_path)
            if raw_head is not None:
                staged = raw_head.get("staged")
                if isinstance(staged, dict) and staged.get("batch_id") == batch_id:
                    commits = list(raw_head.get("recent_commits", []))
                    commits.append(
                        {
                            "idempotency_key": f"{batch['idempotency_key']}:{page_id}",
                            "fingerprint": spec["content_sha256"],
                            "base_revision": spec["base_revision"],
                            "revision": spec["target_revision"],
                        }
                    )
                    rev_ids = dict(raw_head.get("revision_ids") or {})
                    rev_ids[str(int(spec["target_revision"]))] = spec["target_revision_id"]
                    finalized_head = {
                        **raw_head,
                        "revision": int(spec["target_revision"]),
                        "title": spec["title"],
                        "folder": spec["folder"],
                        "status_as_of": spec["status_as_of"],
                        "updated_at": int(spec["updated_at"]),
                        "last_batch_id": batch_id,
                        "revision_ids": rev_ids,
                        "recent_commits": commits[-16:],
                    }
                    finalized_head.pop("staged", None)
                    finalized_head.pop("format", None)
                    try:
                        await self._write_json(head_path, finalized_head, head_gen)
                    except WikiRefused as exc:
                        if exc.code != "WIKI_REVISION_CONFLICT":
                            raise

            page_key = await self._resolve_spec_page_key(spec)
            rev_doc = await self._read_revision_with_key(
                spec["target_revision_id"], page_key=page_key
            )
            await self._refresh_indexes_for_page(rev_doc)

        finalized_batch = {**batch, "state": "finalized"}
        finalized_batch.pop("format", None)
        await self._write_json(batch_path, finalized_batch, batch_gen)
        return self._public_batch({"format": 1, **finalized_batch})

    async def _cleanup_aborted_batch(self, batch: dict[str, Any]) -> None:
        batch_id = batch["batch_id"]
        for spec in batch.get("items", []):
            head_path = self._head_path(spec["page_id"])
            raw_head, head_gen = await self._read_json(head_path)
            if raw_head is None:
                continue
            staged = raw_head.get("staged")
            if not isinstance(staged, dict) or staged.get("batch_id") != batch_id:
                continue
            if int(raw_head.get("revision", 0)) < 1:
                await self.store.delete(head_path)
                continue
            cleaned = dict(raw_head)
            cleaned.pop("staged", None)
            cleaned.pop("format", None)
            try:
                await self._write_json(head_path, cleaned, head_gen)
            except WikiRefused:
                pass

    async def recover_batch(self, batch_id: str) -> dict[str, Any]:
        validated = validate_batch_id(batch_id)
        try:
            return await self._drive_batch(validated)
        except WikiRefused as exc:
            if exc.code == "WIKI_REVISION_CONFLICT":
                batch, _ = await self._read_json(self._batch_path(validated))
                if batch is not None and batch.get("state") == "aborted":
                    return self._public_batch(batch)
            raise

    async def batch_status(self, batch_id: str) -> dict[str, Any]:
        batch, _ = await self._read_json(self._batch_path(validate_batch_id(batch_id)))
        if batch is None:
            raise WikiRefused("WIKI_NOT_FOUND", 404)
        return self._public_batch(batch)

    async def incomplete_batches(self) -> list[dict[str, Any]]:
        pending: list[dict[str, Any]] = []
        for path in await self._list_all_paths("wiki/v1/batches"):
            batch, _ = await self._read_json(path)
            if batch is None:
                continue
            if batch.get("state") in {"committing", "committed"}:
                pending.append(self._public_batch(batch))
        pending.sort(key=lambda item: item["batch_id"])
        return pending

    @staticmethod
    def _public_batch(batch: dict[str, Any]) -> dict[str, Any]:
        state = str(batch["state"])
        return {
            "batch_id": batch["batch_id"],
            "state": state,
            "complete": state in {"committed", "finalized"},
            "pages": [
                {
                    "page_id": item["page_id"],
                    "base_revision": int(item["base_revision"]),
                    "target_revision": int(item["target_revision"]),
                }
                for item in batch.get("items", [])
            ],
        }

    async def backlinks(self, page_id: str) -> dict[str, Any]:
        """Return verified outbound and inbound edges after rechecking live owner access."""
        validated_id = validate_page_id(page_id)
        target_page = await self.read_page(validated_id)
        raw_graph, _ = await self._read_json(self._index_path("backlinks"))
        if raw_graph is None:
            await self.rebuild_indexes()
            raw_graph, _ = await self._read_json(self._index_path("backlinks"))
        graph = BacklinkGraph.from_dict(raw_graph) if raw_graph is not None else BacklinkGraph()

        inbound_verified: list[dict[str, Any]] = []
        for candidate in graph.inbound_for(validated_id):
            source_id = candidate["source_page_id"]
            try:
                live_source = await self.read_page(source_id)
            except WikiRefused as exc:
                if exc.code in {"WIKI_NOT_FOUND", "WIKI_BATCH_INCOMPLETE", "WIKI_KEY_ERASED"}:
                    continue
                raise
            matching_edges = [
                edge
                for edge in live_source["links"]
                if edge["target_page_id"] == validated_id
                and edge["relation"] == candidate["relation"]
                and edge.get("anchor_claim_id", "") == candidate.get("anchor_claim_id", "")
            ]
            for edge in matching_edges:
                entry: dict[str, Any] = {
                    "source_page_id": source_id,
                    "source_title": live_source["title"],
                    "source_folder": live_source["folder"],
                    "source_revision": live_source["revision"],
                    "relation": edge["relation"],
                }
                if "anchor_claim_id" in edge:
                    entry["anchor_claim_id"] = edge["anchor_claim_id"]
                if "note" in edge:
                    entry["note"] = edge["note"]
                inbound_verified.append(entry)

        outbound_verified: list[dict[str, Any]] = []
        for edge in target_page["links"]:
            dest_id = edge["target_page_id"]
            try:
                live_dest = await self.read_page(dest_id)
            except WikiRefused as exc:
                if exc.code in {"WIKI_NOT_FOUND", "WIKI_BATCH_INCOMPLETE", "WIKI_KEY_ERASED"}:
                    continue
                raise
            entry = {
                "target_page_id": dest_id,
                "target_title": live_dest["title"],
                "target_folder": live_dest["folder"],
                "target_revision": live_dest["revision"],
                "relation": edge["relation"],
            }
            if "anchor_claim_id" in edge:
                entry["anchor_claim_id"] = edge["anchor_claim_id"]
            if "note" in edge:
                entry["note"] = edge["note"]
            outbound_verified.append(entry)

        return {
            "page_id": validated_id,
            "revision": target_page["revision"],
            "inbound": inbound_verified,
            "outbound": outbound_verified,
        }

    async def search(
        self, query: str, *, limit: int = 10, folder: str | None = None
    ) -> list[dict[str, Any]]:
        """Run bounded BM25 lexical search and revalidate live page custody before returning."""
        if not isinstance(query, str):
            raise WikiRefused("WIKI_SCHEMA_INVALID", 400)
        normalized_folder = None if folder is None else validate_folder(folder)
        raw_lexical, _ = await self._read_json(self._index_path("lexical"))
        if raw_lexical is None:
            await self.rebuild_indexes()
            raw_lexical, _ = await self._read_json(self._index_path("lexical"))
        index = (
            LexicalSearchIndex.from_dict(raw_lexical)
            if raw_lexical is not None
            else LexicalSearchIndex()
        )

        candidates = index.query_candidates(query, limit=min(max(limit * 2, limit), 50))
        results: list[dict[str, Any]] = []
        for candidate in candidates:
            if len(results) >= limit:
                break
            try:
                live_page = await self.read_page(candidate["page_id"])
            except WikiRefused as exc:
                if exc.code in {"WIKI_NOT_FOUND", "WIKI_BATCH_INCOMPLETE", "WIKI_KEY_ERASED"}:
                    continue
                raise
            if normalized_folder is not None and live_page["folder"] != normalized_folder:
                continue
            from .writer import strip_secret_spans

            active_claims = [
                claim for claim in live_page["claims"] if claim["status"] in {"active", "uncertain"}
            ]
            raw_snippet = live_page["tldr"] or (
                active_claims[0]["statement"] if active_claims else live_page["body"][:200]
            )
            snippet, _ = strip_secret_spans(str(raw_snippet))
            results.append(
                {
                    "page_id": live_page["page_id"],
                    "revision": live_page["revision"],
                    "title": live_page["title"],
                    "folder": live_page["folder"],
                    "status_as_of": live_page["status_as_of"],
                    "score": candidate["score"],
                    "matched_terms": candidate["matched_terms"],
                    "snippet": snippet,
                    "source_ids": live_page["source_ids"],
                }
            )
        return results

    async def rebuild_indexes(self) -> dict[str, Any]:
        """Reconstruct backlink and BM25 lexical indexes strictly from committed pages."""
        live_revisions: list[WikiPageRevision] = []
        for head_path in await self._list_all_paths("wiki/v1/heads"):
            raw_head, _ = await self._read_json(head_path)
            if raw_head is None:
                continue
            effective_head, _ = await self._resolve_effective_head(raw_head)
            if effective_head is None or effective_head.get("state") == "trashed":
                continue
            try:
                page_key = await self._resolve_head_page_key(effective_head)
            except WikiRefused as exc:
                if exc.code == "WIKI_KEY_ERASED":
                    continue
                raise
            rev_id = self._revision_id_for(effective_head, int(effective_head["revision"]))
            rev_doc = await self._read_revision_with_key(rev_id, page_key=page_key)
            live_revisions.append(rev_doc)

        graph = BacklinkGraph.from_pages(live_revisions)
        lexical = LexicalSearchIndex.from_pages(live_revisions)
        claims_idx = ClaimIndex.from_pages(live_revisions)

        for name, obj in (("backlinks", graph), ("lexical", lexical), ("claims", claims_idx)):
            path = self._index_path(name)
            for _ in range(4):
                _, gen = await self._read_json(path)
                payload = obj.to_dict()
                payload.pop("format", None)
                try:
                    await self._write_json(path, payload, gen)
                    break
                except WikiRefused as exc:
                    if exc.code != "WIKI_REVISION_CONFLICT":
                        raise

        return {
            "page_count": len(live_revisions),
            "backlinks_digest": graph.digest(),
            "lexical_digest": lexical.digest(),
            "claims_digest": claims_idx.digest(),
        }

    async def read_hot_digest(self) -> str:
        """Read the bounded hot working-memory digest (<= 8,000 chars)."""
        raw, _ = await self._read_json(self._hot_digest_path())
        if raw is None:
            return ""
        markdown = raw.get("markdown", "")
        if not isinstance(markdown, str) or len(markdown) > WIKI_HOT_MAX_CHARS:
            raise WikiRefused("WIKI_SCHEMA_INVALID", 409)
        return markdown

    async def write_hot_digest(self, markdown: str) -> dict[str, Any]:
        """Persist bounded root/hot.md.enc under CAS."""
        if (
            not isinstance(markdown, str)
            or len(markdown) > WIKI_HOT_MAX_CHARS
            or "\x00" in markdown
        ):
            raise WikiRefused("WIKI_HOT_BUDGET_EXCEEDED", 400)
        normalized = markdown.replace("\r\n", "\n").strip()
        path = self._hot_digest_path()
        updated_at = int(time.time() * 1000)
        for _ in range(4):
            _, gen = await self._read_json(path)
            try:
                await self._write_json(
                    path,
                    {"markdown": normalized, "updated_at": updated_at},
                    gen,
                )
                return {"char_count": len(normalized), "updated_at": updated_at}
            except WikiRefused as exc:
                if exc.code != "WIKI_REVISION_CONFLICT":
                    raise
        raise WikiRefused("WIKI_REVISION_CONFLICT", 409)

    async def read_capture_checkpoint(self) -> WikiCaptureCheckpoint:
        raw, _ = await self._read_json(self._capture_checkpoint_path())
        return WikiCaptureCheckpoint.from_mapping(raw)

    async def write_capture_checkpoint(
        self, checkpoint: WikiCaptureCheckpoint | dict[str, Any]
    ) -> WikiCaptureCheckpoint:
        parsed = (
            checkpoint
            if isinstance(checkpoint, WikiCaptureCheckpoint)
            else WikiCaptureCheckpoint.from_mapping(checkpoint)
        )
        path = self._capture_checkpoint_path()
        for _ in range(4):
            _, gen = await self._read_json(path)
            try:
                await self._write_json(path, parsed.to_dict(), gen)
                return parsed
            except WikiRefused as exc:
                if exc.code != "WIKI_REVISION_CONFLICT":
                    raise
        raise WikiRefused("WIKI_REVISION_CONFLICT", 409)

    async def put_tombstone(
        self, tombstone: dict[str, Any] | WikiTombstone, *, idempotency_key: str
    ) -> dict[str, Any]:
        validate_idempotency_key(idempotency_key)
        parsed = (
            tombstone
            if isinstance(tombstone, WikiTombstone)
            else WikiTombstone.from_mapping(tombstone)
        )
        path = self._tombstone_path(parsed.tombstone_id)
        existing, _ = await self._read_json(path)
        if existing is not None:
            stored = WikiTombstone.from_mapping(existing)
            if stored != parsed:
                raise WikiRefused("WIKI_IDEMPOTENCY_CONFLICT", 409)
            return stored.to_dict()
        await self._write_json(path, parsed.to_dict(), ABSENT)
        if parsed.target_kind == "page":
            await self._shred_page_epochs_in_keyring(parsed.target_id, keep_epoch=None)
        return parsed.to_dict()

    async def get_tombstone(self, tombstone_id: str) -> dict[str, Any]:
        raw, _ = await self._read_json(self._tombstone_path(tombstone_id))
        if raw is None:
            raise WikiRefused("WIKI_NOT_FOUND", 404)
        return WikiTombstone.from_mapping(raw).to_dict()

    async def list_tombstones(self) -> list[dict[str, Any]]:
        import asyncio

        paths = await self._list_all_paths("wiki/v1/tombstones")
        if not paths:
            return []
        sem = asyncio.Semaphore(8)

        async def _load_tb(path: str) -> dict[str, Any] | None:
            async with sem:
                raw, _ = await self._read_json(path)
            return WikiTombstone.from_mapping(raw).to_dict() if raw is not None else None

        loaded = await asyncio.gather(*(_load_tb(path) for path in paths))
        out = [item for item in loaded if item is not None]
        out.sort(key=lambda item: (item["created_at"], item["tombstone_id"]))
        return out

    async def put_projection_receipt(
        self, receipt: dict[str, Any] | WikiProjectionReceipt, *, idempotency_key: str
    ) -> dict[str, Any]:
        validate_idempotency_key(idempotency_key)
        parsed = (
            receipt
            if isinstance(receipt, WikiProjectionReceipt)
            else WikiProjectionReceipt.from_mapping(receipt)
        )
        path = self._receipt_path(parsed.receipt_id)
        existing_raw, gen = await self._read_json(path)
        if existing_raw is not None:
            existing = WikiProjectionReceipt.from_mapping(existing_raw)
            if existing == parsed:
                return existing.to_dict()
            # Out-of-order stale retry fence: never regress monotonic (page_revision, source_revision),
            # and never resurrect a tombstoned projection back to materialized at an equal/older revision.
            if (parsed.page_revision, parsed.source_revision) < (
                existing.page_revision,
                existing.source_revision,
            ):
                raise WikiRefused("WIKI_PROJECTION_STALE_REVISION", 409)
            if (
                existing.tombstone_id is not None
                and parsed.state == "materialized"
                and (parsed.page_revision, parsed.source_revision)
                <= (existing.page_revision, existing.source_revision)
            ):
                raise WikiRefused("WIKI_PROJECTION_TOMBSTONED", 409)
        await self._write_json(path, parsed.to_dict(), gen)
        return parsed.to_dict()

    async def get_projection_receipt(self, receipt_id: str) -> dict[str, Any]:
        raw, _ = await self._read_json(self._receipt_path(receipt_id))
        if raw is None:
            raise WikiRefused("WIKI_NOT_FOUND", 404)
        return WikiProjectionReceipt.from_mapping(raw).to_dict()

    async def list_projection_receipts(self, *, domain: str | None = None) -> list[dict[str, Any]]:
        import asyncio

        normalized_domain = None if domain is None else validate_projection_domain(domain)
        paths = await self._list_all_paths("wiki/v1/receipts")
        if not paths:
            return []
        sem = asyncio.Semaphore(8)

        async def _load_rec(path: str) -> dict[str, Any] | None:
            async with sem:
                raw, _ = await self._read_json(path)
            if raw is None:
                return None
            parsed = WikiProjectionReceipt.from_mapping(raw)
            if normalized_domain is not None and parsed.domain != normalized_domain:
                return None
            return parsed.to_dict()

        loaded = await asyncio.gather(*(_load_rec(path) for path in paths))
        out = [item for item in loaded if item is not None]
        out.sort(key=lambda item: (item["domain"], item["json_path"], item["receipt_id"]))
        return out

    async def trace_claim(self, claim_id: str, *, as_of_date: str | None = None) -> dict[str, Any]:
        """Trace a claim via ClaimIndex, revalidating live page custody, sources, and tombstones."""
        validated_claim_id = validate_claim_id(claim_id)
        tombstones = await self.list_tombstones()
        claim_tombstones = [
            tb
            for tb in tombstones
            if tb["target_kind"] == "claim" and tb["target_id"] == validated_claim_id
        ]

        raw_claims, _ = await self._read_json(self._index_path("claims"))
        if raw_claims is None:
            await self.rebuild_indexes()
            raw_claims, _ = await self._read_json(self._index_path("claims"))
        index = ClaimIndex.from_dict(raw_claims) if raw_claims is not None else ClaimIndex()
        indexed = index.lookup_claim(validated_claim_id)
        if indexed is None:
            if claim_tombstones:
                latest_tb = claim_tombstones[-1]
                return {
                    "status": "stale",
                    "claim_id": validated_claim_id,
                    "reason": latest_tb["reason_code"],
                    "tombstone_id": latest_tb["tombstone_id"],
                    **(
                        {"superseded_by": latest_tb["superseded_by"]}
                        if latest_tb.get("superseded_by")
                        else {}
                    ),
                }
            return {"status": "absent", "claim_id": validated_claim_id}

        try:
            live_page = await self.read_page(indexed["page_id"], require_settled=True)
        except WikiRefused as exc:
            if exc.code == "WIKI_NOT_FOUND":
                return {"status": "absent", "claim_id": validated_claim_id}
            if exc.code == "WIKI_KEY_ERASED":
                return {"status": "stale", "claim_id": validated_claim_id, "reason": "key_erased"}
            if exc.code == "WIKI_BATCH_INCOMPLETE":
                return {
                    "status": "unavailable",
                    "claim_id": validated_claim_id,
                    "code": "batch_incomplete",
                }
            raise

        live_claim = next(
            (c for c in live_page["claims"] if c["claim_id"] == validated_claim_id),
            None,
        )
        if live_claim is None:
            return {"status": "absent", "claim_id": validated_claim_id}

        page_tombstoned = any(
            tb["target_kind"] == "page" and tb["target_id"] == live_page["page_id"]
            for tb in tombstones
        )
        source_tombstoned = any(
            tb["target_kind"] == "source" and tb["target_id"] in live_claim["source_ids"]
            for tb in tombstones
        )
        sources: list[dict[str, Any]] = []
        for src_id in live_claim["source_ids"]:
            try:
                sources.append(await self.get_source(src_id))
            except WikiRefused as exc:
                if exc.code != "WIKI_NOT_FOUND":
                    raise

        contradicting_claim_ids: list[str] = []
        for conflict in indexed.get("contradictions", ()):
            try:
                conflict_page = await self.read_page(conflict["source_page_id"])
            except WikiRefused:
                continue
            has_live_edge = any(
                edge.get("relation") == "contradicts"
                and edge.get("anchor_claim_id") == validated_claim_id
                for edge in conflict_page.get("links", ())
            )
            if has_live_edge:
                for other_claim in conflict_page.get("claims", ()):
                    if other_claim.get("status") in {"active", "uncertain"}:
                        contradicting_claim_ids.append(other_claim["claim_id"])

        expired = bool(
            as_of_date
            and live_claim.get("valid_until")
            and str(live_claim["valid_until"]) < str(as_of_date)
        )
        is_stale = (
            bool(claim_tombstones)
            or page_tombstoned
            or source_tombstoned
            or live_claim["status"] in {"superseded", "retracted"}
            or expired
        )
        is_conflicted = not is_stale and (
            live_claim["status"] == "uncertain" or bool(contradicting_claim_ids)
        )
        status = "stale" if is_stale else ("conflicted" if is_conflicted else "ok")
        return {
            "status": status,
            "claim_id": validated_claim_id,
            "page_id": live_page["page_id"],
            "page_title": live_page["title"],
            "page_revision": live_page["revision"],
            "claim": live_claim,
            "sources": sources,
            "contradicting_claim_ids": sorted(set(contradicting_claim_ids)),
            **({"tombstone_id": claim_tombstones[-1]["tombstone_id"]} if claim_tombstones else {}),
        }

    async def export_wiki(self) -> dict[str, Any]:
        """Export an owner-scoped deterministic snapshot with zero encryption key material."""
        await self.check()
        pages: list[dict[str, Any]] = []
        for entry in await self.list_pages():
            pages.append(await self.read_page(entry["page_id"]))

        sources: list[dict[str, Any]] = []
        for source_path in await self._list_all_paths("wiki/v1/sources"):
            raw_source, _ = await self._read_json(source_path)
            if raw_source is not None:
                sources.append(WikiSourceRef.from_mapping(raw_source).to_dict())
        sources.sort(key=lambda item: item["source_id"])

        revisions = [
            WikiPageRevision.build(
                page_id=page["page_id"],
                revision=page["revision"],
                title=page["title"],
                folder=page["folder"],
                tldr=page["tldr"],
                status_as_of=page["status_as_of"],
                body=page["body"],
                claims=page["claims"],
                links=page["links"],
                source_ids=page["source_ids"],
                updated_at=page["updated_at"],
            )
            for page in pages
        ]
        graph = BacklinkGraph.from_pages(revisions)
        bundle = {
            "schema": "hussh.personal_wiki.export.v1",
            "owner": self.owner,
            "account_generation": self.account_generation,
            "library_id": self.library_id,
            "pages": pages,
            "sources": sources,
            "backlinks": graph.to_dict()["outbound"],
        }
        digest = hashlib.sha256(
            json.dumps(bundle, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode(
                "utf-8"
            )
        ).hexdigest()
        return {**bundle, "export_sha256": digest}

    async def read_named_checkpoint(self, name: str) -> tuple[dict[str, Any] | None, int]:
        """Read an encrypted checkpoint document alongside its monotonic logical revision."""
        await self.check()
        raw, _ = await self._read_json(self._named_checkpoint_path(name))
        if raw is None:
            return None, 0
        rev = int(raw.get("checkpoint_revision", 0) or 0)
        payload = raw.get("payload")
        return (dict(payload) if isinstance(payload, dict) else None), rev

    async def write_named_checkpoint(
        self,
        name: str,
        payload: dict[str, Any],
        *,
        expected_revision: int | None = None,
    ) -> tuple[dict[str, Any], int]:
        """CAS-advance an encrypted checkpoint document under ``wiki/v1/checkpoints/``."""
        await self.check()
        if not isinstance(payload, dict):
            raise WikiRefused("WIKI_SCHEMA_INVALID", 400)
        path = self._named_checkpoint_path(name)
        for _ in range(4):
            raw, gen = await self._read_json(path)
            current_rev = int(raw.get("checkpoint_revision", 0) or 0) if raw is not None else 0
            if expected_revision is not None and current_rev != expected_revision:
                raise WikiRefused("WIKI_REVISION_CONFLICT", 409)
            next_rev = current_rev + 1
            envelope = {
                "checkpoint_revision": next_rev,
                "updated_at": int(time.time() * 1000),
                "payload": dict(payload),
            }
            try:
                await self._write_json(path, envelope, gen)
                return dict(payload), next_rev
            except WikiRefused as exc:
                if exc.code != "WIKI_REVISION_CONFLICT" or expected_revision is not None:
                    raise
        raise WikiRefused("WIKI_REVISION_CONFLICT", 409)

    async def rotate_page_content_key_and_prune_history(
        self,
        page_id: str,
        *,
        idempotency_key: str,
        delete_retired_blobs: bool = False,
    ) -> dict[str, Any]:
        """Rotate a page's random-salt 256-bit content key in the sealed monotonic keyring.

        Mints a fresh unstored-random-salt DEK at ``new_epoch``, commits it write-ahead to the
        sealed monotonic keyring, re-seals the latest revision, updates the head to v2 (without
        raw keys in the head), and shreds all prior DEK epochs so ``key_destroyed=True`` is
        mathematically irreversible even to a holder of the owner's master key.
        """
        await self.check()
        validated_id = validate_page_id(page_id)
        idem = validate_idempotency_key(idempotency_key)
        head_path = self._head_path(validated_id)
        raw_head, head_gen = await self._read_json(head_path)
        if raw_head is None:
            raise WikiRefused("WIKI_NOT_FOUND", 404)
        effective_head, pending_batch_id = await self._resolve_effective_head(raw_head)
        if pending_batch_id is not None:
            raise WikiRefused("WIKI_BATCH_INCOMPLETE", 409)
        if effective_head is None or effective_head.get("state") == "trashed":
            raise WikiRefused("WIKI_NOT_FOUND", 404)

        current_rev = int(effective_head["revision"])
        old_key_version = int(effective_head.get("key_version", 1) or 1)
        old_epoch = int(effective_head.get("key_epoch", 0) or 0)
        old_key = await self._resolve_head_page_key(effective_head)
        # Preserve v2 keyring handling for already-v2 pages (never downgrade v2 -> v1),
        # while keeping v1 rotations rollback-safe during Step 1 (write_v2_keyring=False).
        use_v2_keyring = self.write_v2_keyring or old_key_version >= 2
        if use_v2_keyring:
            new_epoch = max(old_epoch, self._keyring_page_epochs.get(validated_id, 0)) + 1
        else:
            new_epoch = old_epoch + 1
        current_rev_id = self._revision_id_for(effective_head, current_rev)
        current_doc = await self._read_revision_with_key(current_rev_id, page_key=old_key)

        if use_v2_keyring:
            new_key = await self._ensure_page_dek_in_keyring(validated_id, new_epoch)
        else:
            new_key = self._derive_legacy_v1_page_content_key(validated_id, new_epoch)
        rotated_rev_id = self._make_revision_id(
            validated_id, current_rev, f"{idem}:epoch:{new_epoch}"
        )
        await self._write_immutable_revision(
            current_doc, revision_id=rotated_rev_id, page_key=new_key
        )
        verified_doc = await self._read_revision_with_key(rotated_rev_id, page_key=new_key)
        if verified_doc.content_sha256() != current_doc.content_sha256():
            raise WikiRefused("WIKI_INTEGRITY_FAILURE", 409)

        retired_rev_ids = [
            str(rid)
            for _rev_key, rid in dict(effective_head.get("revision_ids") or {}).items()
            if str(rid) != rotated_rev_id
        ]
        target_key_version = 2 if use_v2_keyring else 1
        updated_head: dict[str, Any] = {
            **effective_head,
            "key_version": target_key_version,
            "key_epoch": new_epoch,
            "revision_ids": {str(current_rev): rotated_rev_id},
        }
        if use_v2_keyring:
            updated_head.pop("content_key_b64", None)
        else:
            updated_head["content_key_b64"] = base64.b64encode(new_key).decode("ascii")
        updated_head.pop("format", None)
        await self._write_json(head_path, updated_head, head_gen)

        shredded_slots = (
            await self._shred_page_epochs_in_keyring(validated_id, keep_epoch=new_epoch)
            if use_v2_keyring
            else 0
        )

        blobs_deleted = 0
        delete_fn = getattr(self.store, "delete", None)
        physical_supported = callable(delete_fn)
        if delete_retired_blobs and callable(delete_fn):
            for retired_id in retired_rev_ids:
                retired_path = self._revision_path(retired_id)
                await delete_fn(retired_path)
                blobs_deleted += 1

        return {
            "page_id": validated_id,
            "revision": current_rev,
            "old_key_epoch": old_epoch,
            "new_key_epoch": new_epoch,
            "key_version": target_key_version,
            "keyring_epoch": self._keyring_epoch,
            "shredded_key_slots": shredded_slots,
            "key_destroyed": True,
            "retired_revision_count": len(retired_rev_ids),
            "physical_erasure_supported": physical_supported,
            "blobs_deleted_count": blobs_deleted,
            "physical_erasure_under_retention": bool(
                delete_retired_blobs
                and physical_supported
                and blobs_deleted == len(retired_rev_ids)
            ),
        }

    async def forget_page(
        self,
        page_id: str,
        *,
        idempotency_key: str,
        delete_blobs: bool = True,
    ) -> dict[str, Any]:
        """Permanently erase a Wiki page: durable tombstone + keyring DEK shred + blob removal."""
        await self.check()
        validated_id = validate_page_id(page_id)
        idem = validate_idempotency_key(idempotency_key)
        head_path = self._head_path(validated_id)
        raw_head, _ = await self._read_json(head_path)
        rev_ids: list[str] = []
        if raw_head is not None:
            rev_ids = [str(rid) for rid in dict(raw_head.get("revision_ids") or {}).values()]

        tb_hex = hashlib.sha256(
            f"{self.owner}|page_forget|{validated_id}".encode("utf-8")
        ).hexdigest()[:16]
        tombstone = WikiTombstone(
            tombstone_id=f"wtb_{tb_hex}",
            target_kind="page",
            target_id=validated_id,
            reason_code="owner_request",
            created_at=int(time.time() * 1000),
            page_id=validated_id,
        )
        # Write-ahead durable tombstone also shreds all page DEKs inside the monotonic keyring.
        await self.put_tombstone(tombstone, idempotency_key=f"{idem}:page_tb"[:120])

        blobs_deleted = 0
        delete_fn = getattr(self.store, "delete", None)
        if delete_blobs and callable(delete_fn):
            for rid in rev_ids:
                if await delete_fn(self._revision_path(rid)):
                    blobs_deleted += 1
            if raw_head is not None and await delete_fn(head_path):
                blobs_deleted += 1

        return {
            "page_id": validated_id,
            "tombstone_id": tombstone.tombstone_id,
            "key_destroyed": True,
            "keyring_epoch": self._keyring_epoch,
            "blobs_deleted_count": blobs_deleted,
        }

    async def migrate_legacy_v1_pages_to_keyring(
        self,
        *,
        delete_retired_blobs: bool = True,
        force_scan: bool = False,
        _fail_after_step: str | None = None,
    ) -> dict[str, Any]:
        """Idempotent, crash-safe one-time wake migration of legacy v1 deterministic-key pages.

        Re-wraps every legacy v1 page (``key_version < 2`` or ``content_key_b64`` in head)
        into a fresh unstored-random-salt DEK committed write-ahead to the sealed monotonic
        keyring, verifies every re-sealed revision ciphertext before flipping the head, shreds
        the legacy epoch in the keyring, and purges retired legacy revision blobs.
        """
        await self.check()
        if not force_scan:
            ckpt, _ = await self.read_named_checkpoint(KEYRING_MIGRATION_CHECKPOINT)
            if ckpt is not None and ckpt.get("status") == "completed":
                self._wake_keyring_migration_done = True
                return {
                    "status": "already_completed",
                    "migrated_count": 0,
                    "migrated_page_ids": [],
                    "purged_legacy_blobs": 0,
                    "skipped_pending_batches": 0,
                    "skipped_damaged_page_ids": [],
                    "keyring_epoch": self._keyring_epoch,
                }

        head_paths = await self._list_all_paths("wiki/v1/heads")
        if not head_paths:
            self._wake_keyring_migration_done = True
            return {
                "status": "noop",
                "migrated_count": 0,
                "migrated_page_ids": [],
                "purged_legacy_blobs": 0,
                "skipped_pending_batches": 0,
                "skipped_damaged_page_ids": [],
                "keyring_epoch": self._keyring_epoch,
            }

        await self._load_keyring_from_store()
        delete_fn = getattr(self.store, "delete", None)
        can_delete = bool(delete_retired_blobs and callable(delete_fn))

        migrated_page_ids: list[str] = []
        skipped_damaged_page_ids: list[str] = []
        purged_legacy_blobs = 0
        skipped_pending_batches = 0

        for head_path in head_paths:
            page_id_for_damage = head_path
            try:
                raw_head, head_gen = await self._read_json(head_path)
                if raw_head is None:
                    continue
                raw_page_id = raw_head.get("page_id")
                if isinstance(raw_page_id, str) and raw_page_id:
                    page_id_for_damage = raw_page_id
                effective_head, pending_batch_id = await self._resolve_effective_head(raw_head)
                if pending_batch_id is not None:
                    skipped_pending_batches += 1
                    continue
                if effective_head is None:
                    continue

                page_id = validate_page_id(effective_head.get("page_id"))
                page_id_for_damage = page_id
                if page_id in self._keyring_erased_pages:
                    continue

                is_v2 = (
                    int(effective_head.get("key_version", 1) or 1) >= 2
                    and "content_key_b64" not in effective_head
                )
                if is_v2:
                    # Finish crash-recovery cleanup of any legacy blobs deferred after head commit.
                    pending_purge = list(effective_head.get("pending_legacy_purge_ids") or ())
                    if pending_purge:
                        old_ep = int(effective_head.get("key_epoch", 1) or 1)
                        await self._shred_page_epochs_in_keyring(page_id, keep_epoch=old_ep)
                        if can_delete and callable(delete_fn):
                            for old_rid in pending_purge:
                                if await delete_fn(self._revision_path(str(old_rid))):
                                    purged_legacy_blobs += 1
                        cleaned_head = dict(effective_head)
                        cleaned_head.pop("pending_legacy_purge_ids", None)
                        cleaned_head.pop("format", None)
                        await self._write_json(head_path, cleaned_head, head_gen)
                    continue

                old_epoch = int(effective_head.get("key_epoch", 0) or 0)
                old_key = self._head_key(effective_head)
                old_rev_map = dict(effective_head.get("revision_ids") or {})
                if not old_rev_map:
                    skipped_damaged_page_ids.append(page_id)
                    continue

                # Step A: Read and verify EVERY existing revision before writing anything.
                # Any unreadable/tampered legacy revision fails here before keyring or head mutation,
                # preserving the damaged page's original ciphertext untouched.
                revisions_plain: list[tuple[str, str, WikiPageRevision]] = []
                for rev_str, old_rid in sorted(old_rev_map.items(), key=lambda kv: int(kv[0])):
                    doc = await self._read_revision_with_key(str(old_rid), page_key=old_key)
                    revisions_plain.append((str(rev_str), str(old_rid), doc))

                # Step B: Write-ahead mint/reuse deterministic target epoch DEK in sealed keyring.
                target_epoch = old_epoch + 1
                new_key = await self._ensure_page_dek_in_keyring(page_id, target_epoch)
                if _fail_after_step == "keyring_mint":
                    raise RuntimeError("simulated_migration_crash_after_keyring_mint")

                # Step C: Re-seal every revision under new_key and verify ciphertext before head flip.
                new_rev_map: dict[str, str] = {}
                retired_old_ids: list[str] = []
                for rev_str, old_rid, doc in revisions_plain:
                    new_rid = self._make_revision_id(
                        page_id,
                        int(rev_str),
                        f"keyring_v2_migrate:epoch:{target_epoch}",
                    )
                    await self._write_immutable_revision(doc, revision_id=new_rid, page_key=new_key)
                    reopened = await self._read_revision_with_key(new_rid, page_key=new_key)
                    if reopened.content_sha256() != doc.content_sha256():
                        raise WikiRefused("WIKI_INTEGRITY_FAILURE", 409)
                    new_rev_map[rev_str] = new_rid
                    if old_rid != new_rid:
                        retired_old_ids.append(old_rid)
                if _fail_after_step == "reseal_revision":
                    raise RuntimeError("simulated_migration_crash_after_reseal_revision")

                # Step D: Atomic CAS head switch from v1 to v2 (retaining pending purge list for crash recovery
                # and preserving state/trashed metadata in place).
                migrated_head: dict[str, Any] = {
                    **effective_head,
                    "key_version": 2,
                    "key_epoch": target_epoch,
                    "revision_ids": new_rev_map,
                }
                migrated_head.pop("content_key_b64", None)
                migrated_head.pop("format", None)
                if retired_old_ids:
                    migrated_head["pending_legacy_purge_ids"] = retired_old_ids
                next_head_gen = await self._write_json(head_path, migrated_head, head_gen)
                if _fail_after_step == "head_commit":
                    raise RuntimeError("simulated_migration_crash_after_head_commit")

                # Step E: Mark old deterministic epoch erased in keyring and purge retired legacy blobs.
                await self._shred_page_epochs_in_keyring(page_id, keep_epoch=target_epoch)
                if _fail_after_step == "keyring_shred":
                    raise RuntimeError("simulated_migration_crash_after_keyring_shred")

                if retired_old_ids:
                    if can_delete and callable(delete_fn):
                        for old_rid in retired_old_ids:
                            if await delete_fn(self._revision_path(old_rid)):
                                purged_legacy_blobs += 1
                    final_head = dict(migrated_head)
                    final_head.pop("pending_legacy_purge_ids", None)
                    await self._write_json(head_path, final_head, next_head_gen)

                migrated_page_ids.append(page_id)
            except WikiRefused as exc:
                if exc.code not in _DAMAGED_MIGRATION_ERROR_CODES:
                    raise
                skipped_damaged_page_ids.append(page_id_for_damage)
                continue
            except (ValueError, KeyError, TypeError):
                skipped_damaged_page_ids.append(page_id_for_damage)
                continue

        unique_damaged = sorted(set(skipped_damaged_page_ids))
        status = "partial" if (skipped_pending_batches > 0 or unique_damaged) else "completed"
        if status == "completed" and (migrated_page_ids or purged_legacy_blobs or force_scan):
            await self.write_named_checkpoint(
                KEYRING_MIGRATION_CHECKPOINT,
                {
                    "status": "completed",
                    "migrated_page_ids": sorted(migrated_page_ids),
                    "purged_legacy_blobs": purged_legacy_blobs,
                    "keyring_epoch": self._keyring_epoch,
                    "completed_at": int(time.time() * 1000),
                },
            )
        if status == "completed":
            self._wake_keyring_migration_done = True
            self._wake_keyring_migration_damaged_ids = []
        return {
            "status": status,
            "migrated_count": len(migrated_page_ids),
            "migrated_page_ids": sorted(migrated_page_ids),
            "purged_legacy_blobs": purged_legacy_blobs,
            "skipped_pending_batches": skipped_pending_batches,
            "skipped_damaged_page_ids": unique_damaged,
            "keyring_epoch": self._keyring_epoch,
        }

    # ------------------------------------------------------------------
    # Hot-digest persistent pinning (KGP Q4)
    # ------------------------------------------------------------------

    async def get_hot_digest_pins(self) -> dict[str, list[str]]:
        """Read persistent pinned folders and page IDs for 8,000-char hot-digest retention."""
        payload, _ = await self.read_named_checkpoint(HOT_DIGEST_PINS_CHECKPOINT)
        if not isinstance(payload, dict):
            return {"pinned_folders": [], "pinned_page_ids": []}
        folders = sorted(
            {
                str(f).strip().strip("/").lower()
                for f in (payload.get("pinned_folders") or ())
                if str(f or "").strip()
            }
        )
        page_ids = sorted(
            {
                validate_page_id(pid)
                for pid in (payload.get("pinned_page_ids") or ())
                if str(pid or "").strip()
            }
        )
        return {"pinned_folders": folders, "pinned_page_ids": page_ids}

    async def pin_page(self, page_id: str) -> dict[str, list[str]]:
        validated_id = validate_page_id(page_id)
        pins = await self.get_hot_digest_pins()
        if validated_id not in pins["pinned_page_ids"]:
            pins["pinned_page_ids"] = sorted({*pins["pinned_page_ids"], validated_id})
            await self.write_named_checkpoint(HOT_DIGEST_PINS_CHECKPOINT, pins)
        return pins

    async def unpin_page(self, page_id: str) -> dict[str, list[str]]:
        validated_id = validate_page_id(page_id)
        pins = await self.get_hot_digest_pins()
        if validated_id in pins["pinned_page_ids"]:
            pins["pinned_page_ids"] = [p for p in pins["pinned_page_ids"] if p != validated_id]
            await self.write_named_checkpoint(HOT_DIGEST_PINS_CHECKPOINT, pins)
        return pins

    async def pin_folder(self, folder: str) -> dict[str, list[str]]:
        norm = validate_folder(folder).lower()
        pins = await self.get_hot_digest_pins()
        if norm not in pins["pinned_folders"]:
            pins["pinned_folders"] = sorted({*pins["pinned_folders"], norm})
            await self.write_named_checkpoint(HOT_DIGEST_PINS_CHECKPOINT, pins)
        return pins

    async def unpin_folder(self, folder: str) -> dict[str, list[str]]:
        norm = validate_folder(folder).lower()
        pins = await self.get_hot_digest_pins()
        if norm in pins["pinned_folders"]:
            pins["pinned_folders"] = [f for f in pins["pinned_folders"] if f != norm]
            await self.write_named_checkpoint(HOT_DIGEST_PINS_CHECKPOINT, pins)
        return pins

    # ------------------------------------------------------------------
    # Owner-private reclassified facts (KGP Q2 / Q3)
    # ------------------------------------------------------------------

    async def put_owner_private_fact(
        self,
        *,
        domain: str,
        json_path: str,
        value: Any,
        source_ids: list[str] | tuple[str, ...] = (),
        page_id: str | None = None,
        claim_id: str | None = None,
        reason: str = "reclassified_private",
    ) -> dict[str, Any]:
        """Store an encrypted owner-private fact excluded from ordinary Wiki search/hot digest."""
        clean_domain = validate_projection_domain(domain)
        clean_path = validate_projection_json_path(json_path)
        path = self._private_fact_path(clean_domain, clean_path)
        existing, gen = await self._read_json(path)
        next_rev = int(existing.get("revision", 0)) + 1 if existing is not None else 1
        record: dict[str, Any] = {
            "domain": clean_domain,
            "json_path": clean_path,
            "value": value,
            "local_only": True,
            "projection_state": "private_candidate",
            "exposure_eligibility": False,
            "reason": str(reason or "reclassified_private")[:96],
            "source_ids": [validate_source_id(s) for s in source_ids],
            "revision": next_rev,
            "updated_at": int(time.time() * 1000),
        }
        if page_id is not None:
            record["origin_page_id"] = validate_page_id(page_id)
        if claim_id is not None:
            record["origin_claim_id"] = validate_claim_id(claim_id)
        await self._write_json(path, record, gen)
        return record

    async def get_owner_private_fact(self, domain: str, json_path: str) -> dict[str, Any] | None:
        raw, _ = await self._read_json(self._private_fact_path(domain, json_path))
        if raw is None:
            return None
        out = dict(raw)
        out.pop("format", None)
        return out

    async def recall_owner_private_facts(
        self,
        query: str,
        *,
        verify_owner: Callable[[str], bool],
    ) -> list[dict[str, Any]]:
        """Recall owner-private facts strictly after verifying owner identity."""
        await self.check()
        if not callable(verify_owner) or not bool(verify_owner(self.owner)):
            raise WikiRefused("WIKI_OWNER_VERIFICATION_REQUIRED", 403)
        q_tokens = set(tokenize_wiki_text(query))
        paths = await self._list_all_paths("wiki/v1/private_facts")
        hits: list[dict[str, Any]] = []
        for path in paths:
            raw, _ = await self._read_json(path)
            if raw is None:
                continue
            rec = dict(raw)
            rec.pop("format", None)
            haystack = set(
                tokenize_wiki_text(
                    f"{rec.get('domain', '')} {rec.get('json_path', '')} "
                    f"{json.dumps(rec.get('value', ''), ensure_ascii=False)}"
                )
            )
            if not q_tokens or (q_tokens & haystack):
                hits.append(rec)
        hits.sort(
            key=lambda item: (-int(item.get("updated_at") or 0), item["domain"], item["json_path"])
        )
        return hits
