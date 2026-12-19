"""Plane C backend contract tests: Blind Broker Wallet Checkout adapter and Auto-Writer / Root Kernel vault rules."""

from __future__ import annotations

import json
import time
import uuid
from pathlib import Path

import pytest
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.hashes import SHA256
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from pydantic import ValidationError

from hushh_mcp.hushh_adk.manifest import ManifestLoader
from hushh_mcp.one_adk.skill_toolset import load_one_domain_skills
from hushh_mcp.services import pod_sealed_envelope as sealed
from hushh_mcp.services.pod_browser.contracts import BrowserBinding, BrowserRefused
from hushh_mcp.services.pod_browser.credential_contracts import (
    CredentialTarget,
    PaymentCardTargets,
    PaymentCardUseRequest,
)
from hushh_mcp.services.pod_browser.credential_transient import (
    PAYMENT_CARD_PURPOSE,
    CredentialLeaseKeys,
    open_worker_payment_card_lease,
)


def _seal_payment_envelope(recipient_public_b64: str, aad: dict, plaintext: dict) -> dict:
    recipient = sealed.b64url_decode(recipient_public_b64)
    ephemeral = X25519PrivateKey.generate()
    epk = ephemeral.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
    shared = ephemeral.exchange(
        sealed.X25519PublicKey.from_public_bytes(recipient)
        if hasattr(sealed, "X25519PublicKey")
        else __import__(
            "cryptography.hazmat.primitives.asymmetric.x25519", fromlist=["X25519PublicKey"]
        ).X25519PublicKey.from_public_bytes(recipient)
    )
    wrapping = HKDF(
        algorithm=SHA256(),
        length=32,
        salt=epk + recipient,
        info=PAYMENT_CARD_PURPOSE.hkdf_info,
    ).derive(shared)
    iv = b"\x01" * 12
    aad_bytes = json.dumps(aad, sort_keys=True, separators=(",", ":")).encode("utf-8")
    ct = AESGCM(wrapping).encrypt(iv, json.dumps(plaintext).encode("utf-8"), aad_bytes)
    return {
        "v": 1,
        "alg": "X25519-HKDF-SHA256-AES256GCM",
        "epk": sealed.b64url_encode(epk),
        "iv": sealed.b64url_encode(iv),
        "ct": sealed.b64url_encode(ct),
        "aad": aad,
    }


def test_payment_card_targets_never_accept_submit_or_pay_coordinates():
    with pytest.raises(ValidationError):
        PaymentCardTargets.model_validate(
            {
                "cardholder_name": {"x": 10, "y": 10},
                "pan": {"x": 10, "y": 40},
                "expiry_month": {"x": 10, "y": 70},
                "expiry_year": {"x": 80, "y": 70},
                "submit": {"x": 10, "y": 120},
            }
        )


@pytest.mark.asyncio
async def test_payment_card_transient_lease_unwraps_origin_pinned_and_zeros_buffers():
    now = int(time.time())
    binding = BrowserBinding(
        owner_id="owner-vault-1",
        pod_id="pod-vault-1",
        task_id="browser_" + "a" * 32,
        incarnation="inc-1",
        environment="development",
        expires_at=now + 300,
    )
    request = PaymentCardUseRequest(
        operation_id="checkout_op_1",
        handle="card_0123456789abcdef",
        origin="https://checkout.merchant.example",
        control_epoch=2,
        targets=PaymentCardTargets(
            cardholder_name=CredentialTarget(x=100, y=100),
            pan=CredentialTarget(x=100, y=150),
            expiry_month=CredentialTarget(x=100, y=200),
            expiry_year=CredentialTarget(x=160, y=200),
            cvv=CredentialTarget(x=220, y=200),
        ),
    )
    keys = CredentialLeaseKeys(binding)
    pub = keys.prepare(request)
    aad = {
        "purpose": PAYMENT_CARD_PURPOSE.name,
        "ownerId": binding.owner_id,
        "cardId": request.handle,
        "podId": binding.pod_id,
        "leaseKeyId": pub["id"],
        "taskId": binding.task_id,
        "incarnation": binding.incarnation,
        "controlEpoch": request.control_epoch,
        "origin": request.origin,
        "operationId": request.operation_id,
        "expiresAt": now + 45,
        "nonce": str(uuid.uuid4()),
    }
    envelope = _seal_payment_envelope(
        pub["public_key"],
        aad,
        {
            "cardholderName": "Kushal Trivedi",
            "pan": "4242424242424242",
            "expiryMonth": "09",
            "expiryYear": "2029",
            "cvv": "123",
        },
    )

    async def check():
        return None

    captured_lease = None
    async with open_worker_payment_card_lease(
        keys, binding, request, envelope, check=check
    ) as lease:
        captured_lease = lease
        assert lease.cardholder_name == bytearray(b"Kushal Trivedi")
        assert lease.pan == bytearray(b"4242424242424242")
        assert lease.expiry_month == bytearray(b"09")
        assert lease.expiry_year == bytearray(b"2029")
        assert lease.cvv == bytearray(b"123")

    # Immediately zeroed upon exiting context manager.
    assert captured_lease is not None
    assert set(captured_lease.pan) == {0}
    assert set(captured_lease.cardholder_name) == {0}
    assert captured_lease.cvv is not None and set(captured_lease.cvv) == {0}

    # Replay of the consumed one-time lease key is refused.
    with pytest.raises(BrowserRefused):
        async with open_worker_payment_card_lease(keys, binding, request, envelope, check=check):
            pass


def test_auto_writer_and_root_kernel_enforce_vault_secrets_boundary():
    agents_dir = Path(__file__).parents[1] / "hushh_mcp" / "agents"
    auto_writer = ManifestLoader.load(str(agents_dir / "chat_memory_manager" / "agent.yaml"))
    one_root = ManifestLoader.load(str(agents_dir / "one" / "agent.yaml"))
    pkm_structure = ManifestLoader.load(str(agents_dir / "pkm_structure" / "agent.yaml"))

    assert "encrypted Vault (Secrets or Wallet)" in auto_writer.system_instruction
    assert "payment card numbers (PANs)" in auto_writer.system_instruction
    assert "Vault-only vs Blind Broker" in one_root.system_instruction
    # The lean Tier 0 kernel (3fea90e2a5) moved checkout playbooks into the
    # progressive browser skill; 8c6eb3d839 dropped the explicit no-submit line
    # there. The payment boundary is asserted where One actually reads it.
    browser_skill = next(
        skill.instructions
        for skill in load_one_domain_skills()
        if skill.name == "browser-and-blind-broker"
    )
    assert "never auto-submit payments" in browser_skill
    assert "reserved encrypted Secrets and Wallet Vault domains" in pkm_structure.system_instruction
