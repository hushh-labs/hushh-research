# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Cloud-agnostic pod key custody port and Attested Custody Envelope (ACE) adapter.

Unifies pod DEK custody behind one explicit ``KeyCustodyPort`` contract across:
- ``ephemeral`` / ``fleet_hkdf``: shared-simulation env key injection;
- ``owner_kms``: owner-project KMS wrap/unwrap with create-only object storage and
  crypto-erase tombstone enforcement;
- ``owner_vault``: owner Key Vault local RSA-OAEP-256 wrap + vault unwrap proof and
  crypto-erase tombstone enforcement;
- ``ace_envelope``: per-pod X25519 + AES-256-GCM attested custody envelope sealed in
  create-only object storage without requiring per-user cloud IAM Service Accounts
  (removing the 100-SA/project ceiling for Hussh-hosted cells and mapping cleanly
  onto Google Agent Compute Engine and multi-cloud hosted substrates).
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import logging
import os
import threading
from dataclasses import dataclass
from typing import Any, Optional, Protocol, runtime_checkable

from hushh_mcp.services.compute_backend import (
    CUSTODY_ACE_ENVELOPE,
    CUSTODY_EPHEMERAL,
    CUSTODY_FLEET_HKDF,
    CUSTODY_HUB_BROKER,
    CUSTODY_MODES,
    CUSTODY_OWNER_KMS,
    CUSTODY_OWNER_VAULT,
)
from hushh_mcp.services.pod_object_version import ABSENT

logger = logging.getLogger(__name__)

CUSTODY_MODE_ENV = "HUSSH_POD_CUSTODY_MODE"
AWS_KMS_KEY_ENV = "HUSSH_POD_AWS_KMS_KEY_ARN"
ACE_SEAL_SCALAR_ENV = "HUSSH_POD_ACE_SEAL_SCALAR"
ACE_KEY_ID_ENV = "HUSSH_POD_ACE_KEY_ID"
ACE_OWNER_ID_ENV = "HUSSH_POD_ID"
_ACE_ALG = "ACE-X25519-AES256GCM-V1"
_ACE_ENVELOPE_VERSION = 1
_ACE_WRAP_INFO = b"hussh.pod.ace.dek-wrap.v1"
_ACE_NONCE_LEN = 12
_KEY_LEN = 32


@runtime_checkable
class KeyCustodyPort(Protocol):
    """Cloud-neutral interface every pod custody implementation satisfies."""

    @property
    def custody_mode(self) -> str: ...

    def resolve_log_key(self) -> bytes: ...

    def resolve_memory_key(self) -> bytes: ...


def _b64url_encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def _b64url_decode(value: Any) -> bytes:
    if not isinstance(value, str) or not value:
        raise ValueError("missing encoded field")
    return base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))


def ace_custody_configured() -> bool:
    return bool((os.getenv(ACE_SEAL_SCALAR_ENV) or "").strip())


def _ace_aad(*, hushh_id: str, key_id: str) -> bytes:
    return json.dumps(
        {
            "alg": _ACE_ALG,
            "custody_mode": CUSTODY_ACE_ENVELOPE,
            "hushh_id": hushh_id,
            "kid": key_id,
            "v": _ACE_ENVELOPE_VERSION,
        },
        sort_keys=True,
        separators=(",", ":"),
    ).encode("utf-8")


def seal_ace_dek(
    dek: bytes,
    *,
    custodian_public_bytes: bytes,
    hushh_id: str,
    key_id: str,
) -> bytes:
    """Seal a 32-byte pod DEK to the custodian X25519 public key with owner AAD."""
    from hushh_mcp.services.byoc_key_custody import ByocKeyCustodyError  # noqa: PLC0415

    if len(dek) != _KEY_LEN:
        raise ByocKeyCustodyError("the log DEK must be exactly 32 bytes")
    if not hushh_id.strip() or not key_id.strip():
        raise ByocKeyCustodyError("ACE custody requires non-empty hushh_id and key_id")

    from cryptography.hazmat.primitives import hashes, serialization  # noqa: PLC0415
    from cryptography.hazmat.primitives.asymmetric import x25519  # noqa: PLC0415
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM  # noqa: PLC0415
    from cryptography.hazmat.primitives.kdf.hkdf import HKDF  # noqa: PLC0415

    try:
        recipient = x25519.X25519PublicKey.from_public_bytes(custodian_public_bytes)
    except Exception:  # noqa: BLE001
        raise ByocKeyCustodyError("ACE custodian public key is invalid") from None

    ephemeral = x25519.X25519PrivateKey.generate()
    ephemeral_pub = ephemeral.public_key().public_bytes(
        serialization.Encoding.Raw, serialization.PublicFormat.Raw
    )
    shared = ephemeral.exchange(recipient)
    aad = _ace_aad(hushh_id=hushh_id.strip(), key_id=key_id.strip())
    kek = HKDF(
        algorithm=hashes.SHA256(),
        length=_KEY_LEN,
        salt=ephemeral_pub,
        info=_ACE_WRAP_INFO + b"|" + aad,
    ).derive(shared)
    nonce = os.urandom(_ACE_NONCE_LEN)
    ciphertext = AESGCM(kek).encrypt(nonce, dek, aad)
    envelope = {
        "alg": _ACE_ALG,
        "ciphertext": _b64url_encode(ciphertext),
        "epk": _b64url_encode(ephemeral_pub),
        "hushh_id": hushh_id.strip(),
        "kid": key_id.strip(),
        "nonce": _b64url_encode(nonce),
        "v": _ACE_ENVELOPE_VERSION,
    }
    return json.dumps(envelope, sort_keys=True, separators=(",", ":")).encode("utf-8")


def open_ace_dek(
    stored: bytes,
    *,
    custodian_private_bytes: bytes,
    expected_hushh_id: str,
    expected_key_id: str,
) -> bytes:
    """Open a stored ACE DEK envelope, failing closed on any AAD, owner, or key mismatch."""
    from cryptography.hazmat.primitives import hashes  # noqa: PLC0415
    from cryptography.hazmat.primitives.asymmetric import x25519  # noqa: PLC0415
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM  # noqa: PLC0415
    from cryptography.hazmat.primitives.kdf.hkdf import HKDF  # noqa: PLC0415

    from hushh_mcp.services.byoc_key_custody import ByocKeyCustodyError  # noqa: PLC0415

    try:
        envelope = json.loads(stored)
        if (
            not isinstance(envelope, dict)
            or set(envelope) != {"alg", "ciphertext", "epk", "hushh_id", "kid", "nonce", "v"}
            or envelope["alg"] != _ACE_ALG
            or envelope["v"] != _ACE_ENVELOPE_VERSION
        ):
            raise ValueError("envelope shape")
        epk_bytes = _b64url_decode(envelope["epk"])
        nonce = _b64url_decode(envelope["nonce"])
        ciphertext = _b64url_decode(envelope["ciphertext"])
        if len(epk_bytes) != _KEY_LEN or len(nonce) != _ACE_NONCE_LEN:
            raise ValueError("field length")
    except Exception:  # noqa: BLE001
        raise ByocKeyCustodyError("the stored ACE log key envelope is malformed") from None

    if envelope["hushh_id"] != expected_hushh_id.strip():
        raise ByocKeyCustodyError("ACE log key envelope belongs to a different owner pod")
    if envelope["kid"] != expected_key_id.strip():
        raise ByocKeyCustodyError("ACE log key envelope is bound to a different key version")

    try:
        custodian = x25519.X25519PrivateKey.from_private_bytes(custodian_private_bytes)
        peer_epk = x25519.X25519PublicKey.from_public_bytes(epk_bytes)
        shared = custodian.exchange(peer_epk)
        aad = _ace_aad(hushh_id=expected_hushh_id.strip(), key_id=expected_key_id.strip())
        kek = HKDF(
            algorithm=hashes.SHA256(),
            length=_KEY_LEN,
            salt=epk_bytes,
            info=_ACE_WRAP_INFO + b"|" + aad,
        ).derive(shared)
        dek = AESGCM(kek).decrypt(nonce, ciphertext, aad)
    except Exception:  # noqa: BLE001
        raise ByocKeyCustodyError(
            "ACE envelope unwrap failed; refusing to run with a substitute key"
        ) from None

    if len(dek) != _KEY_LEN:
        raise ByocKeyCustodyError("the unwrapped ACE log DEK is not 32 bytes")
    return dek


def refuse_store_after_erasure(store: Any) -> None:
    """Refuse to mint a replacement DEK when a pod crypto-erasure tombstone exists."""
    from hushh_mcp.services.byoc_key_custody import ByocKeyCustodyError  # noqa: PLC0415
    from hushh_mcp.services.pod_crypto_erase import ERASURE_TOMBSTONE_OBJECT  # noqa: PLC0415

    if store.get_with_generation_blocking(ERASURE_TOMBSTONE_OBJECT)[0] is not None:
        raise ByocKeyCustodyError("this agent was erased; refusing to mint a replacement key")


@dataclass(frozen=True)
class EnvLogKeyCustodyAdapter:
    """Shared-simulation / ephemeral env key custody."""

    custody_mode: str = CUSTODY_FLEET_HKDF

    def resolve_log_key(self) -> bytes:
        from hushh_mcp.services.pod_commit_log import log_key_from_env  # noqa: PLC0415

        return bytes(log_key_from_env())

    def resolve_memory_key(self) -> bytes:
        from hushh_mcp.services.byoc_key_custody import ByocKeyCustodyError  # noqa: PLC0415

        raw = (os.getenv("HUSSH_POD_MEMORY_KEY") or "").strip()
        if not raw:
            raise ByocKeyCustodyError("HUSSH_POD_MEMORY_KEY is not set")
        return base64.b64decode(raw)


@dataclass(frozen=True)
class GcpKmsCustodyAdapter:
    """Owner Cloud KMS wrap/unwrap custody with erasure tombstone protection."""

    session: Any = None
    token: Optional[str] = None
    store: Any = None
    custody_mode: str = CUSTODY_OWNER_KMS

    def resolve_log_key(self) -> bytes:
        from hushh_mcp.services.byoc_key_custody import _resolve_gcp_kms_log_key  # noqa: PLC0415

        return bytes(
            _resolve_gcp_kms_log_key(session=self.session, token=self.token, store=self.store)
        )

    def resolve_memory_key(self) -> bytes:
        from hushh_mcp.services.byoc_key_custody import derive_memory_key  # noqa: PLC0415

        return bytes(derive_memory_key(self.resolve_log_key()))


@dataclass(frozen=True)
class AzureKeyVaultCustodyAdapter:
    """Owner Key Vault local RSA-OAEP-256 wrap + unwrap proof custody."""

    session: Any = None
    store: Any = None
    custody_mode: str = CUSTODY_OWNER_VAULT

    def resolve_log_key(self) -> bytes:
        from hushh_mcp.services.pod_key_vault_custody import (  # noqa: PLC0415
            resolve_key_vault_log_key,
        )

        return bytes(resolve_key_vault_log_key(store=self.store, session=self.session))

    def resolve_memory_key(self) -> bytes:
        from hushh_mcp.services.byoc_key_custody import derive_memory_key  # noqa: PLC0415

        return bytes(derive_memory_key(self.resolve_log_key()))


@dataclass(frozen=True)
class AceEnvelopeCustodyAdapter:
    """Zero-per-user-IAM-SA Attested Custody Envelope (ACE) adapter for hosted pods."""

    store: Any = None
    custodian_private_bytes: Optional[bytes] = None
    hushh_id: Optional[str] = None
    key_id: Optional[str] = None
    custody_mode: str = CUSTODY_ACE_ENVELOPE

    def _resolve_inputs(self) -> tuple[Any, bytes, bytes, str, str, str]:
        from cryptography.hazmat.primitives import serialization  # noqa: PLC0415
        from cryptography.hazmat.primitives.asymmetric import x25519  # noqa: PLC0415

        from hushh_mcp.services.byoc_key_custody import (  # noqa: PLC0415
            WRAPPED_KEY_OBJECT_ENV,
            WRAPPED_LOG_KEY_OBJECT,
            ByocKeyCustodyError,
        )

        private_bytes = self.custodian_private_bytes
        if private_bytes is None:
            raw_scalar = (os.getenv(ACE_SEAL_SCALAR_ENV) or "").strip()
            if not raw_scalar:
                raise ByocKeyCustodyError(f"ACE custody requires {ACE_SEAL_SCALAR_ENV}")
            try:
                private_bytes = _b64url_decode(raw_scalar)
            except Exception:  # noqa: BLE001
                raise ByocKeyCustodyError("ACE seal key encoding is invalid") from None

        if len(private_bytes) != _KEY_LEN:
            raise ByocKeyCustodyError("ACE seal key must be 32 bytes")

        try:
            priv = x25519.X25519PrivateKey.from_private_bytes(private_bytes)
            pub_bytes = priv.public_key().public_bytes(
                serialization.Encoding.Raw, serialization.PublicFormat.Raw
            )
        except Exception:  # noqa: BLE001
            raise ByocKeyCustodyError("ACE seal key material is invalid") from None

        owner_id = (self.hushh_id or os.getenv(ACE_OWNER_ID_ENV) or "").strip()
        kid = (self.key_id or os.getenv(ACE_KEY_ID_ENV) or "ace-v1").strip()
        if not owner_id:
            raise ByocKeyCustodyError(f"ACE custody requires {ACE_OWNER_ID_ENV}")

        store = self.store
        if store is None:
            from hushh_mcp.services.pod_storage import resolve_pod_object_store  # noqa: PLC0415

            store = resolve_pod_object_store()

        obj = (os.getenv(WRAPPED_KEY_OBJECT_ENV) or WRAPPED_LOG_KEY_OBJECT).strip()
        return store, private_bytes, pub_bytes, owner_id, kid, obj

    def resolve_log_key(self) -> bytes:
        from hushh_mcp.services.byoc_key_custody import (  # noqa: PLC0415
            ByocKeyCustodyError,
            generate_dek,
        )

        store, priv_bytes, pub_bytes, owner_id, kid, obj = self._resolve_inputs()
        stored, _ = store.get_with_generation_blocking(obj)
        if stored is not None:
            return open_ace_dek(
                stored,
                custodian_private_bytes=priv_bytes,
                expected_hushh_id=owner_id,
                expected_key_id=kid,
            )

        refuse_store_after_erasure(store)
        dek = bytes(generate_dek())
        envelope = seal_ace_dek(
            dek,
            custodian_public_bytes=pub_bytes,
            hushh_id=owner_id,
            key_id=kid,
        )
        # Prove round-trip unwrap before persisting so an unopenable key is never stored.
        if not hmac.compare_digest(
            open_ace_dek(
                envelope,
                custodian_private_bytes=priv_bytes,
                expected_hushh_id=owner_id,
                expected_key_id=kid,
            ),
            dek,
        ):
            raise ByocKeyCustodyError("ACE envelope self-check failed")

        if store.put_if_generation_blocking(obj, envelope, ABSENT) is not None:
            logger.info("ace_custody.log_key_created")
            return dek

        logger.info("ace_custody.log_key_race_lost")
        winner, _ = store.get_with_generation_blocking(obj)
        if winner is None:
            raise ByocKeyCustodyError(
                "another boot claimed the ACE log key, then it could not be read"
            )
        return open_ace_dek(
            winner,
            custodian_private_bytes=priv_bytes,
            expected_hushh_id=owner_id,
            expected_key_id=kid,
        )

    def resolve_memory_key(self) -> bytes:
        from hushh_mcp.services.byoc_key_custody import derive_memory_key  # noqa: PLC0415

        return bytes(derive_memory_key(self.resolve_log_key()))


@dataclass(frozen=True)
class AwsKmsCustodyAdapter:
    """Owner AWS KMS wrap/unwrap custody with AAD encryption context and tombstone guard."""

    kms_client: Any = None
    store: Any = None
    key_arn: Optional[str] = None
    hushh_id: Optional[str] = None
    custody_mode: str = CUSTODY_OWNER_KMS

    def _resolve_inputs(self) -> tuple[Any, Any, str, dict[str, str], str]:
        from hushh_mcp.services.byoc_key_custody import (  # noqa: PLC0415
            WRAPPED_KEY_OBJECT_ENV,
            WRAPPED_LOG_KEY_OBJECT,
            ByocKeyCustodyError,
        )

        arn = (self.key_arn or os.getenv(AWS_KMS_KEY_ENV) or "").strip()
        if not arn:
            raise ByocKeyCustodyError(f"AWS KMS custody requires {AWS_KMS_KEY_ENV}")
        owner_id = (
            self.hushh_id or os.getenv("HUSSH_ID") or os.getenv(ACE_OWNER_ID_ENV) or ""
        ).strip()
        if not owner_id:
            raise ByocKeyCustodyError("AWS KMS custody requires HUSSH_ID for encryption context")
        store = self.store
        if store is None:
            from hushh_mcp.services.pod_storage import resolve_pod_object_store  # noqa: PLC0415

            store = resolve_pod_object_store()
        client = self.kms_client
        if client is None:
            try:
                import boto3  # type: ignore[import-not-found]
            except ImportError as exc:
                raise ByocKeyCustodyError("boto3 is required for live AWS KMS custody") from exc
            from hushh_mcp.services.pod_s3_object_store import (  # noqa: PLC0415
                PodMultiCloudStorageError,
                resolve_aws_boto3_client_kwargs,
            )

            try:
                kms_kwargs = resolve_aws_boto3_client_kwargs("kms")
            except PodMultiCloudStorageError as exc:
                raise ByocKeyCustodyError(str(exc)) from None
            client = boto3.client("kms", **kms_kwargs)
        obj = (os.getenv(WRAPPED_KEY_OBJECT_ENV) or WRAPPED_LOG_KEY_OBJECT).strip()
        context = {"custody_mode": CUSTODY_OWNER_KMS, "hushh_id": owner_id}
        return store, client, arn, context, obj

    @staticmethod
    def _unwrap(client: Any, ciphertext: bytes, *, arn: str, context: dict[str, str]) -> bytes:
        from hushh_mcp.services.byoc_key_custody import ByocKeyCustodyError  # noqa: PLC0415

        try:
            resp = client.decrypt(
                CiphertextBlob=ciphertext,
                KeyId=arn,
                EncryptionContext=context,
            )
            dek = bytes(resp["Plaintext"])
        except Exception:  # noqa: BLE001
            raise ByocKeyCustodyError(
                "AWS KMS unwrap failed; refusing to run with a substitute key"
            ) from None
        if len(dek) != _KEY_LEN:
            raise ByocKeyCustodyError("the unwrapped AWS KMS log DEK is not 32 bytes")
        return dek

    def resolve_log_key(self) -> bytes:
        from hushh_mcp.services.byoc_key_custody import (  # noqa: PLC0415
            ByocKeyCustodyError,
            generate_dek,
        )

        store, client, arn, context, obj = self._resolve_inputs()
        stored, _ = store.get_with_generation_blocking(obj)
        if stored is not None:
            return self._unwrap(client, stored, arn=arn, context=context)

        refuse_store_after_erasure(store)
        dek = bytes(generate_dek())
        try:
            wrapped = bytes(
                client.encrypt(
                    KeyId=arn,
                    Plaintext=dek,
                    EncryptionContext=context,
                )["CiphertextBlob"]
            )
        except Exception:  # noqa: BLE001
            raise ByocKeyCustodyError("AWS KMS wrap failed") from None

        if not hmac.compare_digest(self._unwrap(client, wrapped, arn=arn, context=context), dek):
            raise ByocKeyCustodyError("AWS KMS round-trip verification failed")

        if store.put_if_generation_blocking(obj, wrapped, ABSENT) is not None:
            logger.info("aws_kms_custody.log_key_created")
            return dek

        logger.info("aws_kms_custody.log_key_race_lost")
        winner, _ = store.get_with_generation_blocking(obj)
        if winner is None:
            raise ByocKeyCustodyError(
                "another boot claimed the AWS KMS log key, then it could not be read"
            )
        return self._unwrap(client, winner, arn=arn, context=context)

    def resolve_memory_key(self) -> bytes:
        from hushh_mcp.services.byoc_key_custody import derive_memory_key  # noqa: PLC0415

        return bytes(derive_memory_key(self.resolve_log_key()))


@dataclass(frozen=True)
class HubBrokerCustodyAdapter:
    """Zero-role Hub-brokered regional KMS envelope custody (`custody_mode='hub_broker'`).

    Plaintext DEKs never cross the wire:
    - First boot seals a fresh 32-byte DEK to the Hub Custody Broker X25519 public key,
      receives both the regional-KMS `wrappedDek` and the pod-sealed `sealedDek`, proves
      round-trip unwrap with the pod's durable X25519 private key, and writes `wrappedDek`
      create-only (`ABSENT` CAS) to object storage (adopting the winner on `409`/`412`).
    - Later boots send `wrappedDek` to the Hub and open `sealedDek` locally in pod RAM.
    """

    store: Any = None
    hub_client: Any = None
    hushh_id: Optional[str] = None
    custody_mode: str = CUSTODY_HUB_BROKER

    def _resolve_context(self) -> tuple[Any, Any, str, bytes, str, str]:
        from cryptography.hazmat.primitives import serialization  # noqa: PLC0415

        from hushh_mcp.services.byoc_key_custody import (  # noqa: PLC0415
            WRAPPED_KEY_OBJECT_ENV,
            WRAPPED_LOG_KEY_OBJECT,
            ByocKeyCustodyError,
        )
        from hushh_mcp.services.pod_hub_client import PodHubClient  # noqa: PLC0415
        from hushh_mcp.services.pod_self_registration import (  # noqa: PLC0415
            pod_key_is_durable,
            pod_keypair,
        )

        if not pod_key_is_durable():
            raise ByocKeyCustodyError("hub_broker custody requires a durable pod X25519 keypair")
        kp = pod_keypair()
        priv_bytes = kp.private_key.private_bytes(
            serialization.Encoding.Raw,
            serialization.PrivateFormat.Raw,
            serialization.NoEncryption(),
        )
        owner_pod_id = (
            self.hushh_id or os.getenv("HUSSH_ID") or os.getenv(ACE_OWNER_ID_ENV) or ""
        ).strip()
        if not owner_pod_id:
            raise ByocKeyCustodyError("hub_broker custody requires HUSSH_ID")

        store = self.store
        if store is None:
            from hushh_mcp.services.pod_storage import resolve_pod_object_store  # noqa: PLC0415

            store = resolve_pod_object_store()

        client = self.hub_client if self.hub_client is not None else PodHubClient()
        obj = (os.getenv(WRAPPED_KEY_OBJECT_ENV) or WRAPPED_LOG_KEY_OBJECT).strip()
        return store, client, owner_pod_id, priv_bytes, kp.key_id, obj

    def _unwrap_stored(
        self,
        stored: bytes,
        *,
        client: Any,
        owner_pod_id: str,
        priv_bytes: bytes,
        pod_key_id: str,
    ) -> bytes:
        from hushh_mcp.services.byoc_key_custody import ByocKeyCustodyError  # noqa: PLC0415

        try:
            resp = client.broker_dek_envelope(
                operation="unwrap",
                wrapped_dek=_b64url_encode(stored),
            )
            sealed_pod_bytes = _b64url_decode(resp["sealedDek"])
        except Exception as exc:  # noqa: BLE001
            raise ByocKeyCustodyError(
                "hub custody broker refused DEK unwrap; refusing to run with a substitute key"
            ) from exc
        return open_ace_dek(
            sealed_pod_bytes,
            custodian_private_bytes=priv_bytes,
            expected_hushh_id=owner_pod_id,
            expected_key_id=pod_key_id,
        )

    def resolve_log_key(self) -> bytes:
        from hushh_mcp.services.byoc_key_custody import (  # noqa: PLC0415
            ByocKeyCustodyError,
            generate_dek,
        )

        store, client, owner_pod_id, priv_bytes, pod_key_id, obj = self._resolve_context()
        stored, _ = store.get_with_generation_blocking(obj)
        if stored is not None:
            return self._unwrap_stored(
                stored,
                client=client,
                owner_pod_id=owner_pod_id,
                priv_bytes=priv_bytes,
                pod_key_id=pod_key_id,
            )

        refuse_store_after_erasure(store)
        dek = bytes(generate_dek())
        try:
            broker_info = client.get_custody_broker_key()
            broker_pub = base64.b64decode(broker_info["brokerPublicKey"], validate=True)
            broker_kid = broker_info["brokerKeyId"]
        except Exception as exc:  # noqa: BLE001
            raise ByocKeyCustodyError("hub custody broker key unavailable") from exc

        sealed_for_hub = seal_ace_dek(
            dek,
            custodian_public_bytes=broker_pub,
            hushh_id=owner_pod_id,
            key_id=broker_kid,
        )
        try:
            wrapped_resp = client.broker_dek_envelope(
                operation="wrap",
                sealed_dek=_b64url_encode(sealed_for_hub),
                broker_key_id=broker_kid,
            )
            wrapped_bytes = _b64url_decode(wrapped_resp["wrappedDek"])
            sealed_for_pod = _b64url_decode(wrapped_resp["sealedDek"])
        except Exception as exc:  # noqa: BLE001
            raise ByocKeyCustodyError("hub custody broker refused DEK wrap") from exc

        proved = open_ace_dek(
            sealed_for_pod,
            custodian_private_bytes=priv_bytes,
            expected_hushh_id=owner_pod_id,
            expected_key_id=pod_key_id,
        )
        if not hmac.compare_digest(proved, dek):
            raise ByocKeyCustodyError("hub custody broker round-trip verification failed")

        if store.put_if_generation_blocking(obj, wrapped_bytes, ABSENT) is not None:
            logger.info("hub_broker_custody.log_key_created")
            return dek

        logger.info("hub_broker_custody.log_key_race_lost")
        winner, _ = store.get_with_generation_blocking(obj)
        if winner is None:
            raise ByocKeyCustodyError(
                "another boot claimed the hub-brokered log key, then it could not be read"
            )
        return self._unwrap_stored(
            winner,
            client=client,
            owner_pod_id=owner_pod_id,
            priv_bytes=priv_bytes,
            pod_key_id=pod_key_id,
        )

    def resolve_memory_key(self) -> bytes:
        from hushh_mcp.services.byoc_key_custody import derive_memory_key  # noqa: PLC0415

        return bytes(derive_memory_key(self.resolve_log_key()))


def resolve_key_custody_port(
    *,
    session: Any = None,
    token: Optional[str] = None,
    store: Any = None,
    kms_client: Any = None,
    hub_client: Any = None,
) -> KeyCustodyPort:
    """Resolve the single active ``KeyCustodyPort`` for this pod process."""
    from hushh_mcp.services.byoc_key_custody import (  # noqa: PLC0415
        KEY_VAULT_KEY_ENV,
        KMS_KEY_ENV,
        ByocKeyCustodyError,
    )

    explicit_mode = (os.getenv(CUSTODY_MODE_ENV) or "").strip()
    if explicit_mode and explicit_mode not in CUSTODY_MODES:
        raise ByocKeyCustodyError(f"unsupported {CUSTODY_MODE_ENV}: {explicit_mode}")

    has_gcp_kms = bool((os.getenv(KMS_KEY_ENV) or "").strip())
    has_aws_kms = bool((os.getenv(AWS_KMS_KEY_ENV) or "").strip())
    has_vault = bool((os.getenv(KEY_VAULT_KEY_ENV) or "").strip())
    has_ace = ace_custody_configured()
    has_hub_broker = explicit_mode == CUSTODY_HUB_BROKER
    active_envelopes = (
        int(has_gcp_kms) + int(has_aws_kms) + int(has_vault) + int(has_ace) + int(has_hub_broker)
    )
    if active_envelopes > 1:
        raise ByocKeyCustodyError("a pod's log key has exactly one custodian")

    if explicit_mode == CUSTODY_HUB_BROKER:
        return HubBrokerCustodyAdapter(store=store, hub_client=hub_client)

    if explicit_mode == CUSTODY_OWNER_KMS or (not explicit_mode and (has_gcp_kms or has_aws_kms)):
        if has_aws_kms:
            return AwsKmsCustodyAdapter(kms_client=kms_client, store=store)
        if has_gcp_kms:
            return GcpKmsCustodyAdapter(session=session, token=token, store=store)
        raise ByocKeyCustodyError(
            f"{CUSTODY_OWNER_KMS} requires {KMS_KEY_ENV} or {AWS_KMS_KEY_ENV}"
        )

    if explicit_mode == CUSTODY_OWNER_VAULT or (not explicit_mode and has_vault):
        if not has_vault:
            raise ByocKeyCustodyError(f"{CUSTODY_OWNER_VAULT} requires {KEY_VAULT_KEY_ENV}")
        return AzureKeyVaultCustodyAdapter(session=session, store=store)

    if explicit_mode == CUSTODY_ACE_ENVELOPE or (not explicit_mode and has_ace):
        if not has_ace:
            raise ByocKeyCustodyError(f"{CUSTODY_ACE_ENVELOPE} requires {ACE_SEAL_SCALAR_ENV}")
        return AceEnvelopeCustodyAdapter(store=store)

    mode = explicit_mode or (
        CUSTODY_FLEET_HKDF if (os.getenv("HUSSH_POD_LOG_KEY") or "").strip() else CUSTODY_EPHEMERAL
    )
    return EnvLogKeyCustodyAdapter(custody_mode=mode)


# --- Process-local log key cache -------------------------------------------------
#
# Every remote custodian (hub broker, ACE object store, owner KMS, Key Vault) answers
# ``resolve_log_key`` with a blocking network round trip: read the wrapped key object,
# then unwrap it. Measured live on 2026-12-21, one hub-broker unwrap held the pod's
# event loop for 1.1 to 1.6 s, and about 35 request paths resolve storage per call.
# The unwrapped key is the same for the life of a provisioned identity, so the process
# keeps it once it has been proven, under these rules:
#
# * Keyed on the exact custody inputs (custodian class and mode, owner and pod id,
#   key ids, wrapped key object path, storage location, and a digest of any key
#   material in the environment). A warm-spare claim or handoff sets a new identity,
#   so it misses by construction, and ``clear_pod_log_key_cache`` is also called there.
# * Failures are never cached: an unwrap that raises leaves the cache unchanged.
# * One resolve at a time per identity (single flight), so concurrent first callers
#   share one unwrap instead of each paying the round trip.
# * The wrapped key object is create-only and never rotated in place. Crypto-erasure
#   clears the cache before and after it destroys the key, so a destroyed key is never
#   served from memory; any future rotation path must call ``clear_pod_log_key_cache``.
# * Env/HKDF custody is a local read and is not cached.
_CACHED_CUSTODY_MODES = frozenset(
    {CUSTODY_HUB_BROKER, CUSTODY_ACE_ENVELOPE, CUSTODY_OWNER_KMS, CUSTODY_OWNER_VAULT}
)
_CUSTODY_IDENTITY_ENVS = (
    CUSTODY_MODE_ENV,
    "HUSSH_ID",
    ACE_OWNER_ID_ENV,
    ACE_KEY_ID_ENV,
    ACE_SEAL_SCALAR_ENV,
    AWS_KMS_KEY_ENV,
    "HUSSH_POD_KMS_KEY",
    "HUSSH_POD_KEY_VAULT_KEY",
    "HUSSH_POD_WRAPPED_LOG_KEY_OBJECT",
    "HUSSH_POD_PRIVATE_KEY",
    "HUSSH_POD_PRIVATE_KEY_FILE",
    "POD_STORAGE_BACKEND",
    "POD_STORAGE_LOCAL_ROOT",
    "POD_STORAGE_GCS_BUCKET",
    "POD_STORAGE_GCS_PREFIX",
    "POD_STORAGE_AZURE_BLOB_URL",
    "POD_STORAGE_PREFIX_TOKEN_URL",
)
_log_key_cache: dict[str, bytes] = {}
_log_key_locks: dict[str, threading.Lock] = {}
_log_key_guard = threading.Lock()
_log_key_epoch = 0


def cacheable_custody_identity(port: KeyCustodyPort) -> Optional[str]:
    """A digest of every input that selects this port's key, or None if not cacheable."""
    mode = str(getattr(port, "custody_mode", "") or "")
    if mode not in _CACHED_CUSTODY_MODES:
        return None
    digest = hashlib.sha256()
    digest.update(type(port).__name__.encode())
    digest.update(b"\0" + mode.encode())
    for name in _CUSTODY_IDENTITY_ENVS:
        value = (os.getenv(name) or "").strip()
        digest.update(b"\0" + name.encode() + b"=" + value.encode())
    return digest.hexdigest()


def existing_log_key() -> bytes:
    """Read a local key without unwrapping or provisioning remote custody."""
    port = resolve_key_custody_port()
    if isinstance(port, EnvLogKeyCustodyAdapter):
        return port.resolve_log_key()
    identity = cacheable_custody_identity(port)
    with _log_key_guard:
        cached = _log_key_cache.get(identity) if identity is not None else None
    if cached is None:
        from hushh_mcp.services.byoc_key_custody import ByocKeyCustodyError

        raise ByocKeyCustodyError("Pod log key is not loaded")
    return cached


def resolve_cached_log_key(port: KeyCustodyPort) -> bytes:
    """``port.resolve_log_key()``, unwrapped at most once per custody identity."""
    identity = cacheable_custody_identity(port)
    if identity is None:
        return bytes(port.resolve_log_key())
    with _log_key_guard:
        cached = _log_key_cache.get(identity)
        if cached is not None:
            return cached
        lock = _log_key_locks.setdefault(identity, threading.Lock())
        epoch = _log_key_epoch
    with lock:
        with _log_key_guard:
            cached = _log_key_cache.get(identity)
            if cached is not None:
                return cached
        key = bytes(port.resolve_log_key())
        with _log_key_guard:
            # A clear that ran while this unwrap was in flight wins: do not repopulate.
            if _log_key_epoch == epoch:
                _log_key_cache[identity] = key
        return key


def pod_log_key_epoch() -> int:
    """Moves on every key clear, so work begun before one can tell that it is out of date."""
    return _log_key_epoch


def clear_pod_log_key_cache() -> None:
    """Forget every cached log key (erasure, rotation, warm-spare claim, tests)."""
    from hushh_mcp.services.mail_meeting_settlement import (  # noqa: PLC0415
        forget as forget_meetings,
    )
    from hushh_mcp.services.pod_storage import forget_shared_pod_log  # noqa: PLC0415

    global _log_key_epoch
    with _log_key_guard:
        _log_key_epoch += 1
        _log_key_cache.clear()
    # The shared log holds that key, so it goes with it; so do meetings read for Mail.
    forget_shared_pod_log()
    forget_meetings()
