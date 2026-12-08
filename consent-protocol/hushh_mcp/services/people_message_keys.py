"""Vault-owner account key directory; private key payloads remain client ciphertext."""

from __future__ import annotations

import base64
import json
import os
from uuid import UUID

from cryptography.hazmat.primitives.asymmetric import ec
from sqlalchemy import text

from db.db_client import get_db
from hushh_mcp.services.account_deletion_lifecycle_service import (
    AccountDeletionLifecycleService,
    account_deletion_user_hash,
)


class PeopleKeyError(RuntimeError):
    def __init__(self, code: str, message: str, status: int = 409):
        self.code, self.message, self.status = code, message, status
        super().__init__(message)


def _wire(row) -> dict:
    return {
        "keyId": str(row["key_id"]),
        "publicKeyJwk": row["public_key_jwk"],
        "encryptedPrivateKey": row["encrypted_private_key"],
    }


def _base64(value: str, size: int, *, url: bool = False) -> bytes:
    if not isinstance(value, str):
        raise ValueError("invalid encoding")
    plain = value.replace("-", "+").replace("_", "/") if url else value
    result = base64.b64decode(plain + "=" * (-len(plain) % 4), validate=True)
    encoded = (
        base64.urlsafe_b64encode(result).decode().rstrip("=")
        if url
        else base64.b64encode(result).decode()
    )
    if len(result) != size or encoded != value:
        raise ValueError("invalid encoding")
    return result


def validate_backup(record: dict) -> tuple[str, dict, dict]:
    try:
        if set(record) != {"keyId", "publicKeyJwk", "encryptedPrivateKey"}:
            raise ValueError("invalid fields")
        key_id = str(UUID(record["keyId"]))
        public, backup = record["publicKeyJwk"], record["encryptedPrivateKey"]
        if (
            set(public) != {"kty", "crv", "x", "y"}
            or public["kty"] != "EC"
            or public["crv"] != "P-256"
        ):
            raise ValueError("invalid public key")
        ec.EllipticCurvePublicKey.from_encoded_point(
            ec.SECP256R1(),
            b"\x04" + _base64(public["x"], 32, url=True) + _base64(public["y"], 32, url=True),
        )
        if (
            set(backup) != {"algorithm", "encoding", "ciphertext", "iv", "tag"}
            or backup["algorithm"] != "aes-256-gcm"
            or backup["encoding"] != "base64"
        ):
            raise ValueError("invalid private backup")
        if not isinstance(backup["ciphertext"], str) or not 4 <= len(backup["ciphertext"]) <= 12000:
            raise ValueError("invalid private backup")
        cipher = base64.b64decode(backup["ciphertext"], validate=True)
        if not cipher or base64.b64encode(cipher).decode() != backup["ciphertext"]:
            raise ValueError("invalid private backup")
        _base64(backup["iv"], 12)
        _base64(backup["tag"], 16)
    except (ValueError, TypeError, KeyError, AttributeError) as error:
        raise PeopleKeyError(
            "PEOPLE_KEY_INVALID", "The secure message key could not be verified.", 422
        ) from error
    return key_id, public, backup


class PeopleMessageKeys:
    def __init__(self, db=None):
        self._db = db

    @property
    def db(self):
        if self._db is None:
            self._db = get_db()
        return self._db

    @staticmethod
    def enabled() -> bool:
        return os.getenv("DIRECT_MESSAGES_CLIENT_E2EE_ENABLED") == "1"

    def _owner(self, conn, owner: str) -> str:
        AccountDeletionLifecycleService.lock_user_writes_in_transaction(conn, user_ids=[owner])
        deleted = conn.execute(
            text("SELECT 1 FROM account_deletion_tombstones WHERE user_id_hash=:digest"),
            {"digest": account_deletion_user_hash(owner)},
        ).first()
        row = conn.execute(
            text("SELECT public_person_ref FROM actor_profiles WHERE user_id=:owner FOR KEY SHARE"),
            {"owner": owner},
        ).first()
        if deleted or not row or not row[0]:
            raise PeopleKeyError(
                "PEOPLE_ACCOUNT_UNAVAILABLE",
                "Your account is not available for secure messaging.",
                403,
            )
        return str(row[0])

    @staticmethod
    def _current(conn, owner: str, *, lock: bool = False):
        query = (
            "SELECT * FROM direct_message_recipient_keys WHERE user_id=:owner AND status='active'"
        )
        if lock:
            query += " FOR UPDATE"
        return conn.execute(text(query), {"owner": owner}).mappings().first()

    def state(self, owner: str) -> dict:
        if not self.enabled():
            return {"enabled": False}
        with self.db.engine.begin() as conn:
            person_ref = self._owner(conn, owner)
            key = self._current(conn, owner)
            return {"enabled": True, "personRef": person_ref, "key": _wire(key) if key else None}

    def register(self, owner: str, record: dict, expected_active_key_id: str | None) -> dict:
        if not self.enabled():
            raise PeopleKeyError(
                "PEOPLE_ENCRYPTION_UNAVAILABLE", "Secure messaging is not available yet.", 404
            )
        key_id, public, backup = validate_backup(record)
        with self.db.engine.begin() as conn:
            person_ref = self._owner(conn, owner)
            conn.execute(
                text("SELECT pg_advisory_xact_lock(hashtextextended(:key,0))"),
                {"key": f"people-recipient-key:{owner}"},
            )
            active = self._current(conn, owner, lock=True)
            if active and str(active["key_id"]) == key_id:
                if active["public_key_jwk"] != public or active["encrypted_private_key"] != backup:
                    raise PeopleKeyError(
                        "PEOPLE_KEY_IMMUTABLE", "This key already has a different recovery record."
                    )
                return {"personRef": person_ref, "key": _wire(active)}
            actual = str(active["key_id"]) if active else None
            if actual != expected_active_key_id:
                raise PeopleKeyError(
                    "PEOPLE_KEY_CHANGED", "Your secure message key changed. Refresh and try again."
                )
            old = conn.execute(
                text(
                    "SELECT 1 FROM direct_message_recipient_keys WHERE user_id=:owner AND key_id=CAST(:key AS UUID)"
                ),
                {"owner": owner, "key": key_id},
            ).first()
            if old:
                raise PeopleKeyError("PEOPLE_KEY_RETIRED", "Choose a new secure message key.")
            if active:
                conn.execute(
                    text(
                        "UPDATE direct_message_recipient_keys SET status='rotated',rotated_at=clock_timestamp() WHERE user_id=:owner AND key_id=CAST(:key AS UUID)"
                    ),
                    {"owner": owner, "key": actual},
                )
            row = (
                conn.execute(
                    text("""INSERT INTO direct_message_recipient_keys(user_id,key_id,public_key_jwk,encrypted_private_key)
                VALUES(:owner,CAST(:key AS UUID),CAST(:public AS JSONB),CAST(:backup AS JSONB)) RETURNING *"""),
                    {
                        "owner": owner,
                        "key": key_id,
                        "public": json.dumps(public),
                        "backup": json.dumps(backup),
                    },
                )
                .mappings()
                .one()
            )
            return {"personRef": person_ref, "key": _wire(row)}
