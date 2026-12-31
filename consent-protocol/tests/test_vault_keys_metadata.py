import json
import threading

import pytest

from db.db_client import DatabaseExecutionError
from hushh_mcp.services.vault_keys_service import VaultKeysService


class _FakeSQLResult:
    def __init__(self, rows=None, rowcount=0):
        self._rows = rows or []
        self.rowcount = rowcount

    def fetchone(self):
        if not self._rows:
            return None
        return self._rows[0]

    def fetchall(self):
        return self._rows

    def scalar(self):
        return next(iter(self._rows[0].values())) if self._rows else None


class _FakeSQLConnection:
    def __init__(self, db):
        self._db = db

    def execute(self, statement, params):
        sql = " ".join(str(statement).strip().split()).lower()
        db = self._db.db

        if "select vault_status, vault_key_hash" in sql and "from vault_keys" in sql:
            rows = [
                {
                    "vault_status": row.get("vault_status"),
                    "vault_key_hash": row.get("vault_key_hash"),
                    "primary_method": row.get("primary_method"),
                    "primary_wrapper_id": row.get("primary_wrapper_id"),
                    "recovery_encrypted_vault_key": row.get("recovery_encrypted_vault_key"),
                    "recovery_salt": row.get("recovery_salt"),
                    "recovery_iv": row.get("recovery_iv"),
                }
                for row in db["vault_keys"]
                if row.get("user_id") == params["user_id"]
            ]
            return _FakeSQLResult(rows=rows, rowcount=len(rows))

        if (
            "select method, wrapper_id, encrypted_vault_key, salt, iv" in sql
            and "from vault_key_wrappers" in sql
        ):
            fields = (
                "method",
                "wrapper_id",
                "encrypted_vault_key",
                "salt",
                "iv",
                "passkey_credential_id",
                "passkey_prf_salt",
                "passkey_rp_id",
                "passkey_provider",
                "passkey_device_label",
                "passkey_last_used_at",
            )
            rows = [
                {field: row.get(field) for field in fields}
                for row in db["vault_key_wrappers"]
                if row.get("user_id") == params["user_id"]
            ]
            rows.sort(key=lambda row: (row.get("method") or "", row.get("wrapper_id") or ""))
            return _FakeSQLResult(rows=rows, rowcount=len(rows))

        if "select vault_key_hash, primary_method, primary_wrapper_id from vault_keys" in sql:
            rows = [
                {
                    "vault_key_hash": row.get("vault_key_hash"),
                    "primary_method": row.get("primary_method"),
                    "primary_wrapper_id": row.get("primary_wrapper_id"),
                }
                for row in db["vault_keys"]
                if row.get("user_id") == params["user_id"]
            ]
            return _FakeSQLResult(rows=rows, rowcount=len(rows))

        if "select method, wrapper_id from vault_key_wrappers" in sql:
            rows = [
                {"method": row.get("method"), "wrapper_id": row.get("wrapper_id")}
                for row in db["vault_key_wrappers"]
                if row.get("user_id") == params["user_id"]
            ]
            return _FakeSQLResult(rows=rows, rowcount=len(rows))

        if "update vault_keys set primary_method" in sql:
            if db.get("_update_raises"):
                raise RuntimeError("forced primary update failure")
            updated = []
            for row in db["vault_keys"]:
                if (
                    row.get("user_id") == params["user_id"]
                    and row.get("primary_method") == params["primary_method"]
                    and row.get("primary_wrapper_id") == params["primary_wrapper"]
                ):
                    row.update(
                        {
                            "primary_method": params["fallback_method"],
                            "primary_wrapper_id": params["fallback_wrapper"],
                            "updated_at": params["updated_at"],
                        }
                    )
                    updated.append({"user_id": row["user_id"]})
            return _FakeSQLResult(rows=updated, rowcount=len(updated))

        if (
            "delete from vault_key_wrappers" in sql
            and "and method = :method" in sql
            and "and wrapper_id = :wrapper_id" in sql
        ):
            if db.get("_delete_raises"):
                raise RuntimeError("forced wrapper delete failure")
            keep = []
            deleted = []
            for row in db["vault_key_wrappers"]:
                if (
                    row.get("user_id") == params["user_id"]
                    and row.get("method") == params["method"]
                    and row.get("wrapper_id") == params["wrapper_id"]
                ):
                    deleted.append({"method": row.get("method")})
                    continue
                keep.append(row)
            db["vault_key_wrappers"] = keep
            return _FakeSQLResult(rows=deleted, rowcount=len(deleted))

        if "insert into vault_keys" in sql:
            incoming = dict(params)
            existing_index = next(
                (
                    idx
                    for idx, row in enumerate(db["vault_keys"])
                    if row.get("user_id") == incoming.get("user_id")
                ),
                None,
            )
            if existing_index is None:
                db["vault_keys"].append(incoming)
            else:
                current = db["vault_keys"][existing_index]
                current.update(
                    {
                        "vault_key_hash": incoming["vault_key_hash"],
                        "primary_method": incoming["primary_method"],
                        "primary_wrapper_id": incoming["primary_wrapper_id"],
                        "recovery_encrypted_vault_key": incoming["recovery_encrypted_vault_key"],
                        "recovery_salt": incoming["recovery_salt"],
                        "recovery_iv": incoming["recovery_iv"],
                        "updated_at": incoming["updated_at"],
                    }
                )
            return _FakeSQLResult(rows=[{"user_id": incoming["user_id"]}], rowcount=1)

        if "insert into actor_profiles" in sql:
            user_id = params["user_id"]
            has_vault = any(row.get("user_id") == user_id for row in db["vault_keys"])
            if not has_vault:
                return _FakeSQLResult(rows=[], rowcount=0)

            existing = next(
                (row for row in db["actor_profiles"] if row.get("user_id") == user_id),
                None,
            )
            if existing:
                return _FakeSQLResult(rows=[], rowcount=0)

            db["actor_profiles"].append(
                {
                    "user_id": user_id,
                    "personas": ["investor"],
                    "last_active_persona": "investor",
                    "investor_marketplace_opt_in": False,
                }
            )
            rows = [{"user_id": user_id}] if "returning user_id" in sql else []
            return _FakeSQLResult(rows=rows, rowcount=1)

        if "delete from vault_key_wrappers" in sql:
            user_id = params["user_id"]
            existing = db["vault_key_wrappers"]
            db["vault_key_wrappers"] = [row for row in existing if row.get("user_id") != user_id]
            deleted = len(existing) - len(db["vault_key_wrappers"])
            return _FakeSQLResult(rowcount=deleted)

        if "insert into vault_key_wrappers" in sql:
            incoming = dict(params)
            if incoming["method"] in self._db.fail_wrapper_methods:
                raise RuntimeError(f"forced wrapper insert failure: {incoming['method']}")

            existing_index = next(
                (
                    idx
                    for idx, row in enumerate(db["vault_key_wrappers"])
                    if row.get("user_id") == incoming.get("user_id")
                    and row.get("method") == incoming.get("method")
                    and row.get("wrapper_id", "default") == incoming.get("wrapper_id", "default")
                ),
                None,
            )
            if existing_index is None:
                db["vault_key_wrappers"].append(incoming)
            else:
                current = db["vault_key_wrappers"][existing_index]
                current.update(
                    {
                        "encrypted_vault_key": incoming["encrypted_vault_key"],
                        "salt": incoming["salt"],
                        "iv": incoming["iv"],
                        "wrapper_id": incoming["wrapper_id"],
                        "passkey_credential_id": incoming["passkey_credential_id"],
                        "passkey_prf_salt": incoming["passkey_prf_salt"],
                        "passkey_rp_id": incoming["passkey_rp_id"],
                        "passkey_provider": incoming["passkey_provider"],
                        "passkey_device_label": incoming["passkey_device_label"],
                        "passkey_last_used_at": incoming["passkey_last_used_at"],
                        "updated_at": incoming["updated_at"],
                    }
                )
            return _FakeSQLResult(rows=[{"method": incoming["method"]}], rowcount=1)

        if "from internal_access_events" in sql:
            return _FakeSQLResult(rows=[], rowcount=0)  # This account was never reset.

        raise RuntimeError(f"Unsupported SQL in fake engine: {sql}")


class _FakeTransactionContext:
    def __init__(self, db):
        self._db = db
        self._snapshot = None

    def __enter__(self):
        self._snapshot = {
            table: [dict(row) for row in rows] if isinstance(rows, list) else rows
            for table, rows in self._db.db.items()
        }
        return _FakeSQLConnection(self._db)

    def __exit__(self, exc_type, exc, _tb):
        if exc_type is not None:
            self._db.db = {
                table: [dict(row) for row in rows] if isinstance(rows, list) else rows
                for table, rows in self._snapshot.items()
            }
        return False


class _FakeEngine:
    def __init__(self, db):
        self._db = db

    def begin(self):
        return _FakeTransactionContext(self._db)


class _FakeResponse:
    def __init__(self, data):
        self.data = data


class _FakeQuery:
    def __init__(self, db, table_name):
        self.db = db
        self.table_name = table_name
        self._filters = {}
        self._op = "select"
        self._upsert_data = None
        self._update_data = None
        self._insert_data = None
        self._on_conflict = None

    def select(self, _fields):
        self._op = "select"
        return self

    def eq(self, key, value):
        self._filters[key] = value
        return self

    def is_(self, key, value):
        # The real table query uses IS NULL for atomic initial enrollment.
        assert value is None
        return self.eq(key, value)

    def limit(self, _count):
        return self

    def upsert(self, data, on_conflict=None):
        self._op = "upsert"
        self._upsert_data = data
        self._on_conflict = on_conflict
        return self

    def delete(self):
        self._op = "delete"
        return self

    def update(self, data):
        self._op = "update"
        self._update_data = data
        return self

    def insert(self, data):
        self._op = "insert"
        self._insert_data = data
        return self

    def _filtered_rows(self):
        rows = self.db[self.table_name]
        for key, value in self._filters.items():
            rows = [row for row in rows if row.get(key) == value]
        return rows

    def execute(self):
        if self._op == "select":
            return _FakeResponse(self._filtered_rows())

        if self._op == "delete":
            if self.db.get("_delete_raises"):
                raise RuntimeError("forced wrapper delete failure")
            keep = []
            for row in self.db[self.table_name]:
                if all(row.get(key) == value for key, value in self._filters.items()):
                    continue
                keep.append(row)
            self.db[self.table_name] = keep
            return _FakeResponse(None if self.db.get("_delete_returns_none") else [])

        if self._op == "update":
            matched = self._filtered_rows()
            for row in matched:
                row.update(self._update_data)
            return _FakeResponse(matched)

        if self._op == "insert":
            rows = self._insert_data if isinstance(self._insert_data, list) else [self._insert_data]
            inserted = []
            for incoming in rows:
                self.db[self.table_name].append(dict(incoming))
                inserted.append(dict(incoming))
            return _FakeResponse(inserted)

        if self._op == "upsert":
            rows = self._upsert_data if isinstance(self._upsert_data, list) else [self._upsert_data]
            conflict_fields = [f.strip() for f in (self._on_conflict or "").split(",") if f.strip()]
            for incoming in rows:
                matched_index = None
                if conflict_fields:
                    for idx, existing in enumerate(self.db[self.table_name]):
                        if all(
                            existing.get(field) == incoming.get(field) for field in conflict_fields
                        ):
                            matched_index = idx
                            break
                elif "user_id" in incoming:
                    for idx, existing in enumerate(self.db[self.table_name]):
                        if existing.get("user_id") == incoming.get("user_id"):
                            matched_index = idx
                            break

                if matched_index is None:
                    self.db[self.table_name].append(dict(incoming))
                else:
                    current = self.db[self.table_name][matched_index]
                    current.update(incoming)
            return _FakeResponse(rows)

        return _FakeResponse([])


class _FakeDb:
    def __init__(self):
        self.db = {
            "vault_keys": [],
            "vault_key_wrappers": [],
            "actor_profiles": [],
        }
        self.fail_wrapper_methods: set[str] = set()
        self.engine = _FakeEngine(self)

    def table(self, name):
        return _FakeQuery(self.db, name)

    def execute_raw(self, _sql, _params):
        return _FakeResponse([])  # This account was never reset.


@pytest.mark.asyncio
async def test_get_vault_state_returns_multi_wrapper_payload():
    fake = _FakeDb()
    fake.db["vault_keys"].append(
        {
            "user_id": "user-1",
            "vault_key_hash": "hash-1",
            "primary_method": "generated_default_web_prf",
            "primary_wrapper_id": "default",
            "recovery_encrypted_vault_key": "recovery-enc",
            "recovery_salt": "recovery-salt",
            "recovery_iv": "recovery-iv",
        }
    )
    fake.db["vault_key_wrappers"] = [
        {
            "user_id": "user-1",
            "method": "passphrase",
            "wrapper_id": "default",
            "encrypted_vault_key": "enc-pass",
            "salt": "salt-pass",
            "iv": "iv-pass",
            "passkey_credential_id": None,
            "passkey_prf_salt": None,
        },
        {
            "user_id": "user-1",
            "method": "generated_default_web_prf",
            "wrapper_id": "default",
            "encrypted_vault_key": "enc-prf",
            "salt": "salt-prf",
            "iv": "iv-prf",
            "passkey_credential_id": "cred-1",
            "passkey_prf_salt": "prf-salt",
            "passkey_rp_id": "localhost",
        },
    ]

    service = VaultKeysService()
    service._db = fake

    result = await service.get_vault_state("user-1")

    assert result is not None
    assert result["vaultKeyHash"] == "hash-1"
    assert result["primaryMethod"] == "generated_default_web_prf"
    assert result["primaryWrapperId"] == "default"
    assert len(result["wrappers"]) == 2
    assert {wrapper["method"] for wrapper in result["wrappers"]} == {
        "passphrase",
        "generated_default_web_prf",
    }


@pytest.mark.asyncio
async def test_setup_vault_state_persists_passphrase_required_wrapper_set():
    fake = _FakeDb()
    service = VaultKeysService()
    service._db = fake

    await service.setup_vault_state(
        user_id="user-1",
        vault_key_hash="vault-hash",
        primary_method="passphrase",
        recovery_encrypted_vault_key="recovery-enc",
        recovery_salt="recovery-salt",
        recovery_iv="recovery-iv",
        primary_wrapper_id="default",
        wrappers=[
            {
                "method": "passphrase",
                "wrapperId": "default",
                "encryptedVaultKey": "enc-pass",
                "salt": "salt-pass",
                "iv": "iv-pass",
            },
            {
                "method": "generated_default_native_biometric",
                "wrapperId": "default",
                "encryptedVaultKey": "enc-bio",
                "salt": "salt-bio",
                "iv": "iv-bio",
            },
        ],
    )

    assert len(fake.db["vault_keys"]) == 1
    assert fake.db["vault_keys"][0]["primary_method"] == "passphrase"
    assert fake.db["vault_keys"][0]["vault_key_hash"] == "vault-hash"
    assert fake.db["actor_profiles"] == [
        {
            "user_id": "user-1",
            "personas": ["investor"],
            "last_active_persona": "investor",
            "investor_marketplace_opt_in": False,
        }
    ]
    assert len(fake.db["vault_key_wrappers"]) == 2


@pytest.mark.asyncio
async def test_setup_vault_state_offloads_blocking_transaction(monkeypatch):
    service = VaultKeysService()
    caller_thread_id = threading.get_ident()
    worker_thread_id = None

    def fake_setup_sync(**kwargs):
        nonlocal worker_thread_id
        worker_thread_id = threading.get_ident()
        assert kwargs["user_id"] == "user-1"
        return True

    monkeypatch.setattr(service, "_setup_vault_state_sync", fake_setup_sync)

    result = await service.setup_vault_state(
        user_id="user-1",
        vault_key_hash="vault-hash",
        primary_method="passphrase",
        recovery_encrypted_vault_key="recovery-enc",
        recovery_salt="recovery-salt",
        recovery_iv="recovery-iv",
        primary_wrapper_id="default",
        wrappers=[
            {
                "method": "passphrase",
                "wrapperId": "default",
                "encryptedVaultKey": "enc-pass",
                "salt": "salt-pass",
                "iv": "iv-pass",
            }
        ],
    )

    assert result is True
    assert worker_thread_id is not None
    assert worker_thread_id != caller_thread_id


@pytest.mark.asyncio
async def test_setup_vault_state_refuses_active_vault_key_hash_replacement():
    fake = _FakeDb()
    fake.db["vault_keys"].append(
        {
            "user_id": "user-1",
            "vault_status": "active",
            "vault_key_hash": "existing-hash",
            "primary_method": "passphrase",
            "primary_wrapper_id": "default",
            "recovery_encrypted_vault_key": "existing-recovery-enc",
            "recovery_salt": "existing-recovery-salt",
            "recovery_iv": "existing-recovery-iv",
        }
    )
    fake.db["vault_key_wrappers"].append(
        {
            "user_id": "user-1",
            "method": "passphrase",
            "wrapper_id": "default",
            "encrypted_vault_key": "existing-enc-pass",
            "salt": "existing-salt-pass",
            "iv": "existing-iv-pass",
        }
    )

    service = VaultKeysService()
    service._db = fake

    with pytest.raises(ValueError, match="Active vault already exists"):
        await service.setup_vault_state(
            user_id="user-1",
            vault_key_hash="new-hash",
            primary_method="passphrase",
            recovery_encrypted_vault_key="new-recovery-enc",
            recovery_salt="new-recovery-salt",
            recovery_iv="new-recovery-iv",
            primary_wrapper_id="default",
            wrappers=[
                {
                    "method": "passphrase",
                    "wrapperId": "default",
                    "encryptedVaultKey": "new-enc-pass",
                    "salt": "new-salt-pass",
                    "iv": "new-iv-pass",
                }
            ],
        )

    assert fake.db["vault_keys"][0]["vault_key_hash"] == "existing-hash"
    assert fake.db["vault_keys"][0]["recovery_encrypted_vault_key"] == "existing-recovery-enc"
    assert fake.db["vault_key_wrappers"] == [
        {
            "user_id": "user-1",
            "method": "passphrase",
            "wrapper_id": "default",
            "encrypted_vault_key": "existing-enc-pass",
            "salt": "existing-salt-pass",
            "iv": "existing-iv-pass",
        }
    ]


@pytest.mark.asyncio
async def test_setup_vault_state_accepts_exact_active_vault_replay():
    fake = _FakeDb()
    service = VaultKeysService()
    service._db = fake
    setup = {
        "user_id": "user-1",
        "vault_key_hash": "vault-hash",
        "primary_method": "passphrase",
        "recovery_encrypted_vault_key": "recovery-enc",
        "recovery_salt": "recovery-salt",
        "recovery_iv": "recovery-iv",
        "primary_wrapper_id": "default",
        "wrappers": [
            {
                "method": "passphrase",
                "wrapperId": "default",
                "encryptedVaultKey": "enc-pass",
                "salt": "salt-pass",
                "iv": "iv-pass",
            }
        ],
    }

    assert await service.setup_vault_state(**setup) is True
    first_wrapper = dict(fake.db["vault_key_wrappers"][0])
    assert await service.setup_vault_state(**setup) is True

    assert fake.db["vault_key_wrappers"] == [first_wrapper]


@pytest.mark.asyncio
async def test_setup_vault_state_rejects_same_hash_wrapper_replacement():
    fake = _FakeDb()
    service = VaultKeysService()
    service._db = fake
    setup = {
        "user_id": "user-1",
        "vault_key_hash": "vault-hash",
        "primary_method": "passphrase",
        "recovery_encrypted_vault_key": "recovery-enc",
        "recovery_salt": "recovery-salt",
        "recovery_iv": "recovery-iv",
        "primary_wrapper_id": "default",
        "wrappers": [
            {
                "method": "passphrase",
                "wrapperId": "default",
                "encryptedVaultKey": "enc-pass",
                "salt": "salt-pass",
                "iv": "iv-pass",
            }
        ],
    }
    assert await service.setup_vault_state(**setup) is True

    replacement = {**setup, "wrappers": [dict(setup["wrappers"][0])]}
    replacement["wrappers"][0]["encryptedVaultKey"] = "different-enc-pass"
    with pytest.raises(ValueError, match="non-idempotent wrapper replacement"):
        await service.setup_vault_state(**replacement)

    assert fake.db["vault_key_wrappers"][0]["encrypted_vault_key"] == "enc-pass"


def test_ensure_actor_profile_repairs_existing_vault_user():
    fake = _FakeDb()
    fake.db["vault_keys"].append({"user_id": "user-1"})
    service = VaultKeysService()
    service._db = fake

    assert service.ensure_actor_profile("user-1") is True
    assert service.ensure_actor_profile("user-1") is True
    assert [row["user_id"] for row in fake.db["actor_profiles"]] == ["user-1"]


@pytest.mark.asyncio
async def test_setup_vault_state_allows_multiple_wrappers_for_same_method(monkeypatch):
    monkeypatch.setenv(
        "PASSKEY_ALLOWED_RP_IDS",
        "localhost,hushh-webapp-1006304528804.us-central1.run.app,app.hushh.ai",
    )

    fake = _FakeDb()
    service = VaultKeysService()
    service._db = fake

    await service.setup_vault_state(
        user_id="user-1",
        vault_key_hash="vault-hash",
        primary_method="generated_default_web_prf",
        primary_wrapper_id="run-app-rp",
        recovery_encrypted_vault_key="recovery-enc",
        recovery_salt="recovery-salt",
        recovery_iv="recovery-iv",
        wrappers=[
            {
                "method": "passphrase",
                "wrapperId": "default",
                "encryptedVaultKey": "enc-pass",
                "salt": "salt-pass",
                "iv": "iv-pass",
            },
            {
                "method": "generated_default_web_prf",
                "wrapperId": "run-app-rp",
                "encryptedVaultKey": "enc-prf-1",
                "salt": "salt-prf-1",
                "iv": "iv-prf-1",
                "passkeyCredentialId": "cred-1",
                "passkeyPrfSalt": "prf-salt-1",
                "passkeyRpId": "hushh-webapp-1006304528804.us-central1.run.app",
            },
            {
                "method": "generated_default_web_prf",
                "wrapperId": "custom-domain-rp",
                "encryptedVaultKey": "enc-prf-2",
                "salt": "salt-prf-2",
                "iv": "iv-prf-2",
                "passkeyCredentialId": "cred-2",
                "passkeyPrfSalt": "prf-salt-2",
                "passkeyRpId": "app.hushh.ai",
            },
        ],
    )

    wrappers = fake.db["vault_key_wrappers"]
    assert len(wrappers) == 3
    web_prf_wrapper_ids = sorted(
        row["wrapper_id"] for row in wrappers if row["method"] == "generated_default_web_prf"
    )
    assert web_prf_wrapper_ids == ["custom-domain-rp", "run-app-rp"]
    assert fake.db["vault_keys"][0]["primary_wrapper_id"] == "run-app-rp"


def test_allowed_passkey_rp_ids_derive_from_frontend_and_cors(monkeypatch):
    monkeypatch.delenv("PASSKEY_ALLOWED_RP_IDS", raising=False)
    monkeypatch.setenv("APP_FRONTEND_ORIGIN", "https://one.hushh.ai")
    monkeypatch.setenv(
        "CORS_ALLOWED_ORIGINS",
        "https://one.hushh.ai,https://hushh-webapp-rpphvsc3tq-uc.a.run.app",
    )

    allowed = VaultKeysService._get_allowed_passkey_rp_ids()

    assert "localhost" in allowed
    assert "one.hushh.ai" in allowed
    assert "hushh-webapp-rpphvsc3tq-uc.a.run.app" in allowed


def test_allowed_passkey_rp_ids_prefer_explicit_allowlist(monkeypatch):
    monkeypatch.setenv(
        "PASSKEY_ALLOWED_RP_IDS",
        "localhost,127.0.0.1,one.hushh.ai,uat.one.hushh.ai",
    )
    monkeypatch.setenv("APP_FRONTEND_ORIGIN", "https://uat.one.hushh.ai")
    monkeypatch.setenv("CORS_ALLOWED_ORIGINS", "https://uat.one.hushh.ai")

    allowed = VaultKeysService._get_allowed_passkey_rp_ids()

    assert "localhost" in allowed
    assert "one.hushh.ai" in allowed
    assert "uat.one.hushh.ai" in allowed


def test_allowed_passkey_rp_ids_include_uat_website_siblings_only(monkeypatch):
    from hushh_mcp.runtime_settings import clear_runtime_settings_caches

    monkeypatch.delenv("PASSKEY_ALLOWED_RP_IDS", raising=False)
    monkeypatch.delenv("CORS_ALLOWED_ORIGINS", raising=False)
    monkeypatch.setenv("APP_FRONTEND_ORIGIN", "https://uat.one.hushh.ai")
    clear_runtime_settings_caches()

    uat_allowed = VaultKeysService._get_allowed_passkey_rp_ids()
    assert "uat.one.hushh.ai" in uat_allowed
    assert "uat.one.hussh.si" in uat_allowed
    assert "uat.hussh.si" in uat_allowed
    assert "uat.hushh.ai" in uat_allowed
    assert "uat.hussh.ai" in uat_allowed
    assert "www.hussh.si" not in uat_allowed
    assert "one.hushh.ai" not in uat_allowed
    assert "evil.example.com" not in uat_allowed


def test_allowed_passkey_rp_ids_include_prod_website_siblings_only(monkeypatch):
    from hushh_mcp.runtime_settings import clear_runtime_settings_caches

    monkeypatch.delenv("PASSKEY_ALLOWED_RP_IDS", raising=False)
    monkeypatch.delenv("CORS_ALLOWED_ORIGINS", raising=False)
    monkeypatch.setenv("APP_FRONTEND_ORIGIN", "https://one.hushh.ai")
    clear_runtime_settings_caches()

    prod_allowed = VaultKeysService._get_allowed_passkey_rp_ids()
    assert "one.hushh.ai" in prod_allowed
    assert "one.hussh.si" in prod_allowed
    assert "www.hussh.si" in prod_allowed
    assert "hussh.si" in prod_allowed
    assert "www.hussh.ai" in prod_allowed
    assert "www.hushh.ai" in prod_allowed
    assert "uat.hussh.si" not in prod_allowed
    assert "uat.one.hushh.ai" not in prod_allowed
    assert "evil.example.com" not in prod_allowed


@pytest.mark.asyncio
async def test_setup_vault_state_rejects_duplicate_method_wrapper_pairs():
    fake = _FakeDb()
    service = VaultKeysService()
    service._db = fake

    with pytest.raises(
        ValueError, match="Duplicate wrapper method \\+ wrapperId pairs are not allowed"
    ):
        await service.setup_vault_state(
            user_id="user-1",
            vault_key_hash="vault-hash",
            primary_method="passphrase",
            primary_wrapper_id="default",
            recovery_encrypted_vault_key="recovery-enc",
            recovery_salt="recovery-salt",
            recovery_iv="recovery-iv",
            wrappers=[
                {
                    "method": "passphrase",
                    "wrapperId": "default",
                    "encryptedVaultKey": "enc-pass",
                    "salt": "salt-pass",
                    "iv": "iv-pass",
                },
                {
                    "method": "passphrase",
                    "wrapperId": "default",
                    "encryptedVaultKey": "enc-pass-2",
                    "salt": "salt-pass-2",
                    "iv": "iv-pass-2",
                },
            ],
        )


@pytest.mark.asyncio
async def test_upsert_wrapper_rejects_vault_key_hash_mismatch():
    fake = _FakeDb()
    fake.db["vault_keys"].append(
        {
            "user_id": "user-1",
            "vault_key_hash": "expected-hash",
            "primary_method": "passphrase",
            "primary_wrapper_id": "default",
            "recovery_encrypted_vault_key": "recovery-enc",
            "recovery_salt": "recovery-salt",
            "recovery_iv": "recovery-iv",
        }
    )

    service = VaultKeysService()
    service._db = fake

    with pytest.raises(ValueError, match="vaultKeyHash mismatch"):
        await service.upsert_wrapper(
            user_id="user-1",
            vault_key_hash="wrong-hash",
            method="generated_default_native_biometric",
            encrypted_vault_key="enc-bio",
            salt="salt-bio",
            iv="iv-bio",
        )


@pytest.mark.asyncio
async def test_setup_vault_state_requires_passphrase_wrapper():
    fake = _FakeDb()
    service = VaultKeysService()
    service._db = fake

    with pytest.raises(ValueError, match="Passphrase wrapper is mandatory"):
        await service.setup_vault_state(
            user_id="user-1",
            vault_key_hash="vault-hash",
            primary_method="generated_default_web_prf",
            recovery_encrypted_vault_key="recovery-enc",
            recovery_salt="recovery-salt",
            recovery_iv="recovery-iv",
            primary_wrapper_id="default",
            wrappers=[
                {
                    "method": "generated_default_web_prf",
                    "wrapperId": "default",
                    "encryptedVaultKey": "enc-prf",
                    "salt": "salt-prf",
                    "iv": "iv-prf",
                    "passkeyCredentialId": "cred-1",
                    "passkeyPrfSalt": "prf-salt",
                    "passkeyRpId": "localhost",
                }
            ],
        )


@pytest.mark.asyncio
async def test_delete_wrapper_removes_primary_passkey_and_falls_back_to_passphrase():
    fake = _FakeDb()
    fake.db["vault_keys"].append(
        {
            "user_id": "user-1",
            "vault_key_hash": "vault-hash",
            "primary_method": "generated_default_web_prf",
            "primary_wrapper_id": "cred-1",
            "recovery_encrypted_vault_key": "recovery-enc",
            "recovery_salt": "recovery-salt",
            "recovery_iv": "recovery-iv",
        }
    )
    fake.db["vault_key_wrappers"] = [
        {
            "user_id": "user-1",
            "method": "passphrase",
            "wrapper_id": "default",
            "encrypted_vault_key": "enc-pass",
            "salt": "salt-pass",
            "iv": "iv-pass",
        },
        {
            "user_id": "user-1",
            "method": "generated_default_web_prf",
            "wrapper_id": "cred-1",
            "encrypted_vault_key": "enc-prf",
            "salt": "salt-prf",
            "iv": "iv-prf",
            "passkey_credential_id": "cred-1",
            "passkey_prf_salt": "prf-salt",
            "passkey_rp_id": "localhost",
        },
    ]

    service = VaultKeysService()
    service._db = fake

    result = await service.delete_wrapper(
        user_id="user-1",
        vault_key_hash="vault-hash",
        method="generated_default_web_prf",
        wrapper_id="cred-1",
    )

    assert result is True
    assert fake.db["vault_keys"][0]["primary_method"] == "passphrase"
    assert fake.db["vault_keys"][0]["primary_wrapper_id"] == "default"
    assert [row["method"] for row in fake.db["vault_key_wrappers"]] == ["passphrase"]


@pytest.mark.asyncio
async def test_delete_wrapper_accepts_minimal_delete_response_after_verify():
    fake = _FakeDb()
    fake.db["_delete_returns_none"] = True
    fake.db["vault_keys"].append(
        {
            "user_id": "user-1",
            "vault_key_hash": "vault-hash",
            "primary_method": "passphrase",
            "primary_wrapper_id": "default",
        }
    )
    fake.db["vault_key_wrappers"] = [
        {
            "user_id": "user-1",
            "method": "passphrase",
            "wrapper_id": "default",
            "encrypted_vault_key": "enc-pass",
            "salt": "salt-pass",
            "iv": "iv-pass",
        },
        {
            "user_id": "user-1",
            "method": "generated_default_web_prf",
            "wrapper_id": "cred-1",
            "encrypted_vault_key": "enc-prf",
            "salt": "salt-prf",
            "iv": "iv-prf",
            "passkey_credential_id": "cred-1",
            "passkey_prf_salt": "prf-salt",
            "passkey_rp_id": "localhost",
        },
    ]

    service = VaultKeysService()
    service._db = fake

    result = await service.delete_wrapper(
        user_id="user-1",
        vault_key_hash="vault-hash",
        method="generated_default_web_prf",
        wrapper_id="cred-1",
    )

    assert result is True
    assert [row["method"] for row in fake.db["vault_key_wrappers"]] == ["passphrase"]


@pytest.mark.asyncio
async def test_delete_wrapper_rolls_back_primary_when_delete_fails():
    fake = _FakeDb()
    fake.db["_delete_raises"] = True
    fake.db["vault_keys"].append(
        {
            "user_id": "user-1",
            "vault_key_hash": "vault-hash",
            "primary_method": "generated_default_web_prf",
            "primary_wrapper_id": "cred-1",
        }
    )
    fake.db["vault_key_wrappers"] = [
        {
            "user_id": "user-1",
            "method": "passphrase",
            "wrapper_id": "default",
            "encrypted_vault_key": "enc-pass",
            "salt": "salt-pass",
            "iv": "iv-pass",
        },
        {
            "user_id": "user-1",
            "method": "generated_default_web_prf",
            "wrapper_id": "cred-1",
            "encrypted_vault_key": "enc-prf",
            "salt": "salt-prf",
            "iv": "iv-prf",
        },
    ]

    service = VaultKeysService()
    service._db = fake

    with pytest.raises(RuntimeError, match="forced wrapper delete failure"):
        await service.delete_wrapper(
            user_id="user-1",
            vault_key_hash="vault-hash",
            method="generated_default_web_prf",
            wrapper_id="cred-1",
        )

    assert fake.db["vault_keys"][0]["primary_method"] == "generated_default_web_prf"
    assert fake.db["vault_keys"][0]["primary_wrapper_id"] == "cred-1"
    assert {row["method"] for row in fake.db["vault_key_wrappers"]} == {
        "passphrase",
        "generated_default_web_prf",
    }


@pytest.mark.asyncio
async def test_delete_wrapper_rejects_passphrase_removal():
    fake = _FakeDb()
    fake.db["vault_keys"].append(
        {
            "user_id": "user-1",
            "vault_key_hash": "vault-hash",
            "primary_method": "passphrase",
            "primary_wrapper_id": "default",
        }
    )

    service = VaultKeysService()
    service._db = fake

    with pytest.raises(ValueError, match="Passphrase wrapper cannot be removed"):
        await service.delete_wrapper(
            user_id="user-1",
            vault_key_hash="vault-hash",
            method="passphrase",
            wrapper_id="default",
        )


@pytest.mark.asyncio
async def test_delete_wrapper_rejects_stale_vault_key_hash():
    fake = _FakeDb()
    fake.db["vault_keys"].append(
        {
            "user_id": "user-1",
            "vault_key_hash": "vault-hash",
            "primary_method": "generated_default_web_prf",
            "primary_wrapper_id": "cred-1",
        }
    )

    service = VaultKeysService()
    service._db = fake

    with pytest.raises(ValueError, match="vaultKeyHash mismatch"):
        await service.delete_wrapper(
            user_id="user-1",
            vault_key_hash="stale-hash",
            method="generated_default_web_prf",
            wrapper_id="cred-1",
        )


@pytest.mark.asyncio
async def test_setup_vault_state_rolls_back_when_wrapper_insert_fails():
    fake = _FakeDb()
    fake.fail_wrapper_methods.add("generated_default_native_biometric")
    service = VaultKeysService()
    service._db = fake

    with pytest.raises(RuntimeError, match="forced wrapper insert failure"):
        await service.setup_vault_state(
            user_id="user-rollback",
            vault_key_hash="vault-hash",
            primary_method="passphrase",
            recovery_encrypted_vault_key="recovery-enc",
            recovery_salt="recovery-salt",
            recovery_iv="recovery-iv",
            primary_wrapper_id="default",
            wrappers=[
                {
                    "method": "passphrase",
                    "wrapperId": "default",
                    "encryptedVaultKey": "enc-pass",
                    "salt": "salt-pass",
                    "iv": "iv-pass",
                },
                {
                    "method": "generated_default_native_biometric",
                    "wrapperId": "default",
                    "encryptedVaultKey": "enc-bio",
                    "salt": "salt-bio",
                    "iv": "iv-bio",
                },
            ],
        )

    assert fake.db["vault_keys"] == []
    assert fake.db["vault_key_wrappers"] == []


@pytest.mark.asyncio
async def test_ensure_user_entry_creates_placeholder_row():
    fake = _FakeDb()
    service = VaultKeysService()
    service._db = fake

    state = await service.ensure_user_entry("user-placeholder")

    assert state["vaultStatus"] == "placeholder"
    assert state["loginCount"] == 1
    assert len(fake.db["vault_keys"]) == 1
    row = fake.db["vault_keys"][0]
    assert row["vault_status"] == "placeholder"
    assert row["vault_key_hash"] is None
    assert row["recovery_encrypted_vault_key"] is None


@pytest.mark.asyncio
async def test_ensure_user_entry_recovers_from_concurrent_placeholder_insert():
    fake = _FakeDb()

    class _ConcurrentInsertQuery(_FakeQuery):
        def execute(self):
            if self.table_name == "vault_keys" and self._op == "insert":
                self.db["vault_keys"].append(dict(self._insert_data))
                raise DatabaseExecutionError(
                    table_name="vault_keys",
                    operation="insert",
                    details=('duplicate key value violates unique constraint "vault_keys_pkey"'),
                )
            return super().execute()

    fake.table = lambda name: _ConcurrentInsertQuery(fake.db, name)
    service = VaultKeysService()
    service._db = fake

    state = await service.ensure_user_entry("user-race")

    assert state["vaultStatus"] == "placeholder"
    assert len(fake.db["vault_keys"]) == 1


def test_pre_vault_serialization_drops_retired_setup_capabilities():
    state = VaultKeysService._serialize_user_entry(
        {
            "user_id": "user-legacy",
            "setup_capability_ids": '["finance", "pkm", "gmail", "marketplace"]',
            "onboarding_active_capability": "consent",
        }
    )

    assert state["setupCapabilityIds"] == ["gmail", "finance"]
    assert state["onboardingActiveCapability"] is None


def test_pre_vault_serialization_normalizes_declined_capability_ids():
    state = VaultKeysService._serialize_user_entry(
        {
            "user_id": "user-declined",
            "setup_capability_declined_ids": '["gmail", "connections", "marketplace", "calendar"]',
        }
    )

    # "connections" is mandatory and can never be declined, even if a corrupt
    # row somehow carries it -- unlike setup_capability_ids, which legitimately
    # carries it as the AI-access-choice marker.
    assert state["setupCapabilityDeclinedIds"] == ["gmail", "calendar"]


@pytest.mark.asyncio
async def test_pre_vault_update_persists_and_preserves_declined_capability_ids():
    fake = _FakeDb()
    service = VaultKeysService()
    service._db = fake

    first = await service.update_pre_vault_state(
        user_id="user-declined-capability",
        setup_capability_declined_ids=["gmail", "calendar"],
    )
    assert first["setupCapabilityDeclinedIds"] == ["gmail", "calendar"]

    # Omitting the field on a later, unrelated write must leave it untouched --
    # same write-only-if-supplied contract as setup_capability_ids.
    second = await service.update_pre_vault_state(
        user_id="user-declined-capability",
        onboarding_phase="capability_setup",
        onboarding_active_capability="ria",
    )
    assert second["setupCapabilityDeclinedIds"] == ["gmail", "calendar"]


@pytest.mark.asyncio
async def test_pre_vault_update_persists_bounded_chat_onboarding_progress():
    fake = _FakeDb()
    service = VaultKeysService()
    service._db = fake

    first = await service.update_pre_vault_state(
        user_id="user-chat-onboarding",
        one_chat_onboarding={
            "version": 1,
            "status": "in_progress",
            "answered": ["name"],
            "skipped": [],
            "preferredName": "Kushal",
        },
    )
    assert first["oneChatOnboarding"] == {
        "version": 1,
        "firstChat": True,
        "status": "in_progress",
        "answered": ["name"],
        "skipped": [],
        "completedOn": None,
        "tipDismissedOn": None,
    }
    # The stored plaintext row never carries the answer value.
    row = next(r for r in fake.db["vault_keys"] if r["user_id"] == "user-chat-onboarding")
    assert "Kushal" not in row["one_chat_onboarding"]

    # Omitting the field on a later, unrelated write leaves it untouched.
    second = await service.update_pre_vault_state(
        user_id="user-chat-onboarding",
        setup_capability_declined_ids=["gmail"],
    )
    assert second["oneChatOnboarding"]["answered"] == ["name"]

    with pytest.raises(ValueError, match="invalid one chat onboarding state"):
        await service.update_pre_vault_state(
            user_id="user-chat-onboarding",
            one_chat_onboarding={"version": 1, "status": "finished"},
        )


def test_pre_vault_serialization_preserves_integer_timestamps():
    state = VaultKeysService._serialize_user_entry(
        {
            "user_id": "user-timestamps",
            "first_login_at": "1710000000000",
            "setup_state_updated_at": 1710000000001,
            "onboarding_journey_updated_at": "not-a-timestamp",
        }
    )

    assert state["firstLoginAt"] == 1710000000000
    assert state["setupStateUpdatedAt"] == 1710000000001
    assert state["onboardingJourneyUpdatedAt"] is None


@pytest.mark.asyncio
async def test_pre_vault_update_accepts_calendar_active_capability():
    fake = _FakeDb()
    service = VaultKeysService()
    service._db = fake

    state = await service.update_pre_vault_state(
        user_id="user-calendar-capability",
        onboarding_phase="capability_setup",
        onboarding_active_capability="calendar",
    )

    assert state["onboardingActiveCapability"] == "calendar"


def test_pre_vault_serialization_keeps_only_strict_non_secret_runtime_choices():
    valid = VaultKeysService._serialize_user_entry(
        {
            "user_id": "user-runtime-choice",
            "one_runtime_setup_choice": "byok_pending_vault",
        }
    )
    invalid = VaultKeysService._serialize_user_entry(
        {
            "user_id": "user-runtime-choice-invalid",
            "one_runtime_setup_choice": "a-gemini-key-must-never-be-here",
        }
    )

    assert valid["oneRuntimeSetupChoice"] == "byok_pending_vault"
    assert invalid["oneRuntimeSetupChoice"] is None


@pytest.mark.asyncio
async def test_pre_vault_update_rejects_retired_active_capability():
    fake = _FakeDb()
    service = VaultKeysService()
    service._db = fake

    with pytest.raises(ValueError, match="invalid onboarding active capability"):
        await service.update_pre_vault_state(
            user_id="user-retired-capability",
            onboarding_phase="capability_setup",
            onboarding_active_capability="pkm",
        )


@pytest.mark.asyncio
async def test_pre_vault_update_rejects_unknown_runtime_choice():
    fake = _FakeDb()
    service = VaultKeysService()
    service._db = fake

    with pytest.raises(ValueError, match="invalid one runtime setup choice"):
        await service.update_pre_vault_state(
            user_id="user-invalid-runtime-choice",
            one_runtime_setup_choice="not-a-runtime-choice",
        )


@pytest.mark.asyncio
async def test_check_vault_exists_false_for_placeholder_and_true_for_active_with_passphrase():
    fake = _FakeDb()
    service = VaultKeysService()
    service._db = fake

    assert await service.check_vault_exists("user-a") is False

    fake.db["vault_keys"][0]["vault_status"] = "active"
    fake.db["vault_keys"][0]["vault_key_hash"] = "hash"
    fake.db["vault_keys"][0]["recovery_encrypted_vault_key"] = "enc"
    fake.db["vault_keys"][0]["recovery_salt"] = "salt"
    fake.db["vault_keys"][0]["recovery_iv"] = "iv"

    assert await service.check_vault_exists("user-a", ensure_entry=False) is False

    fake.db["vault_key_wrappers"].append(
        {
            "user_id": "user-a",
            "method": "passphrase",
            "wrapper_id": "default",
            "encrypted_vault_key": "enc-pass",
            "salt": "salt-pass",
            "iv": "iv-pass",
        }
    )
    assert await service.check_vault_exists("user-a", ensure_entry=False) is True


@pytest.mark.asyncio
async def test_get_vault_state_returns_none_for_placeholder():
    fake = _FakeDb()
    fake.db["vault_keys"].append(
        {
            "user_id": "user-ghost",
            "vault_status": "placeholder",
            "vault_key_hash": None,
            "primary_method": "passphrase",
            "primary_wrapper_id": "default",
            "recovery_encrypted_vault_key": None,
            "recovery_salt": None,
            "recovery_iv": None,
            "created_at": 1,
            "updated_at": 1,
        }
    )

    service = VaultKeysService()
    service._db = fake

    result = await service.get_vault_state("user-ghost")
    assert result is None


def test_millisecond_fields_survive_normalization() -> None:
    """Every ms field on /api/vault/bootstrap-state was null, and nothing said so.

    `_normalize_int_ms_or_none` was `if value is None: return None` and then the function
    ended -- its `try: return int(value)` body had been spliced into the NEXT function,
    *after* that function's `return`, where it was unreachable. So the normalizer answered
    None for every non-None input: firstLoginAt, lastLoginAt, setupCompletedAt,
    navSetup*At, setupCapabilitiesUpdatedAt, onboardingJourneyUpdatedAt, createdAt and
    updatedAt all serialized as null.

    The quiet consequence is the one worth guarding: `expectedOnboardingJourneyUpdatedAt`
    optimistic concurrency compares against that value, so it was comparing against null
    and could not detect a stale journey at all.

    Broken on purpose: delete the `try` body from `_normalize_int_ms_or_none` and the
    first assertion fails.
    """
    normalize = VaultKeysService._normalize_int_ms_or_none

    assert normalize(1699999999999) == 1699999999999
    assert normalize("1699999999999") == 1699999999999
    assert normalize(1699999999999.0) == 1699999999999

    # Absent stays absent, and unparseable is not a silent zero.
    assert normalize(None) is None
    assert normalize("not-a-timestamp") is None
    assert normalize([]) is None


def test_runtime_setup_choice_normalizer_has_no_unreachable_tail() -> None:
    """The sibling function that the ms body had been spliced into still answers.

    Broken on purpose: return an unvalidated value and the last assertion fails.
    """
    normalize = VaultKeysService._normalize_one_runtime_setup_choice

    assert normalize("hushh_managed_vertex") == "hushh_managed_vertex"
    assert normalize(" byok_pending_vault ") == "byok_pending_vault"
    assert normalize(None) is None
    assert normalize("not_a_choice") is None


@pytest.mark.asyncio
async def test_initial_contacts_enrollment_and_ack_are_bounded_and_monotonic():
    fake = _FakeDb()
    service = VaultKeysService()
    service._db = fake
    initial = await service.get_pre_vault_state("initial-owner")
    assert initial["initialContactsWelcomeAcknowledged"] is None
    enrolled = await service.update_pre_vault_state(
        user_id="initial-owner", initial_contacts_source="device"
    )
    assert enrolled["initialContactsSource"] == "device"
    assert enrolled["initialContactsWelcomeAcknowledged"] is False
    with pytest.raises(ValueError, match="finish setup"):
        await service.update_pre_vault_state(
            user_id="initial-owner", initial_contacts_welcome_acknowledged=True
        )
    row = next(row for row in fake.db["vault_keys"] if row["user_id"] == "initial-owner")
    row.update(
        {
            "vault_status": "active",
            "initial_contacts_circle_id": "00000000-0000-0000-0000-000000000001",
        }
    )
    await service.update_pre_vault_state(user_id="initial-owner", setup_completed=True)
    ack = await service.update_pre_vault_state(
        user_id="initial-owner", initial_contacts_welcome_acknowledged=True
    )
    assert ack["initialContactsWelcomeAcknowledged"] is True
    assert ack["initialContactsCircleId"] == row["initial_contacts_circle_id"]
    replay = await service.update_pre_vault_state(
        user_id="initial-owner", initial_contacts_source="device"
    )
    assert replay["initialContactsWelcomeAcknowledged"] is True
    assert replay["setupCompleted"] is True
    with pytest.raises(ValueError, match="monotonic"):
        await service.update_pre_vault_state(
            user_id="initial-owner", initial_contacts_welcome_acknowledged=False
        )


@pytest.mark.asyncio
async def test_initial_contacts_cannot_enroll_a_completed_legacy_account():
    fake = _FakeDb()
    service = VaultKeysService()
    service._db = fake
    await service.get_pre_vault_state("legacy-owner")
    await service.update_pre_vault_state(user_id="legacy-owner", setup_completed=True)
    with pytest.raises(ValueError, match="enrollment is already closed"):
        await service.update_pre_vault_state(
            user_id="legacy-owner", initial_contacts_source="google"
        )
    state = await service.get_pre_vault_state("legacy-owner")
    assert state["initialContactsWelcomeAcknowledged"] is None


@pytest.mark.asyncio
async def test_initial_contacts_enrollment_cannot_race_root_completion(monkeypatch):
    fake = _FakeDb()
    service = VaultKeysService()
    service._db = fake
    await service.get_pre_vault_state("race-owner")
    original = _FakeQuery.execute

    def race(query):
        if query._op == "update" and "initial_contacts_source" in (query._update_data or {}):
            row = next(row for row in fake.db["vault_keys"] if row["user_id"] == "race-owner")
            row["setup_completed"] = True
        return original(query)

    monkeypatch.setattr(_FakeQuery, "execute", race)
    with pytest.raises(ValueError, match="enrollment is already closed"):
        await service.update_pre_vault_state(user_id="race-owner", initial_contacts_source="google")
    row = next(row for row in fake.db["vault_keys"] if row["user_id"] == "race-owner")
    assert row["setup_completed"] is True
    assert row.get("initial_contacts_welcome_acknowledged") is None


@pytest.mark.asyncio
async def test_first_chat_insert_only_and_terminal():
    service = VaultKeysService()
    service._db = _FakeDb()
    owner = "fresh"
    first = await service.get_pre_vault_state(user_id=owner)
    marker = first["oneChatOnboarding"]
    assert marker["status"] == "in_progress"
    assert marker["firstChat"] is True
    assert set(marker["skipped"]) == {"focus", "tone"}
    service._db.db["vault_keys"][0]["one_chat_onboarding"] = json.dumps(marker, indent=2)
    done = {**marker, "status": "completed", "answered": ["name"]}
    settled = await service.update_pre_vault_state(user_id=owner, one_chat_onboarding=done)
    assert settled["oneChatOnboarding"]["status"] == "completed"
    for retry in (marker, done, {**done, "answered": []}):
        state = await service.update_pre_vault_state(user_id=owner, one_chat_onboarding=retry)
        assert state["oneChatOnboarding"] == settled["oneChatOnboarding"]

    service._db.db["vault_keys"][0]["one_chat_onboarding"] = None
    state = await service.update_pre_vault_state(user_id=owner, one_chat_onboarding=marker)
    assert state["oneChatOnboarding"] is None


async def test_root_replay_preserves_first_chat_and_qualifies_once(monkeypatch):
    service = VaultKeysService()
    service._db = _FakeDb()
    qualified = []
    monkeypatch.setattr(service, "_sync_referral_qualification", qualified.append)
    original = await service.get_pre_vault_state("owner")
    for done in (True, True, False):
        result = await service.update_pre_vault_state(user_id="owner", setup_completed=done)
        assert result["setupCompleted"] is True
        assert result["oneChatOnboarding"] == original["oneChatOnboarding"]
    await service.update_pre_vault_state(user_id="owner", setup_capability_ids=["gmail"])
    assert qualified == ["owner"]


async def test_legacy_progress_cannot_mint_first_chat():
    service = VaultKeysService()
    service._db = _FakeDb()
    state = await service.get_pre_vault_state("owner")
    issued = state["oneChatOnboarding"]
    legacy = {k: v for k, v in issued.items() if k != "firstChat"}
    service._db.db["vault_keys"][0]["one_chat_onboarding"] = json.dumps(legacy)
    result = await service.update_pre_vault_state(user_id="owner", one_chat_onboarding=issued)
    assert result["oneChatOnboarding"] == legacy


async def test_concurrent_first_chat_cannot_replace_committed_answer(monkeypatch):
    service = VaultKeysService()
    service._db = _FakeDb()
    marker = (await service.get_pre_vault_state("owner"))["oneChatOnboarding"]
    service._db.db["vault_keys"][0]["one_chat_onboarding"] = json.dumps(marker, indent=2)
    winner = {**marker, "status": "completed", "answered": ["name"]}
    winner.pop("firstChat")
    execute = _FakeQuery.execute

    def interleave(query):
        if query._op == "update" and "one_chat_onboarding" in query._update_data:
            service._db.db["vault_keys"][0]["one_chat_onboarding"] = json.dumps(winner)
        return execute(query)

    monkeypatch.setattr(_FakeQuery, "execute", interleave)
    result = await service.update_pre_vault_state(
        user_id="owner",
        one_chat_onboarding={**marker, "status": "completed", "skipped": ["name"]},
    )
    assert result["oneChatOnboarding"] == winner
