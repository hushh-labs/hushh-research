"""Ciphertext-only host bridge; ephemeral Browser worker performs the unwrap."""

from __future__ import annotations

from .contracts import BrowserBinding, BrowserExecutionScope, BrowserRefused
from .credential_contracts import CredentialUseRequest, PaymentCardUseRequest
from .credential_transient import open_worker_lease, open_worker_payment_card_lease


async def worker_fill(executor, payload, *, keys) -> dict:
    binding = BrowserBinding.model_validate(payload["binding"])
    scope = BrowserExecutionScope.model_validate(payload["scope"])
    request = CredentialUseRequest.model_validate(payload["request"])
    if request.control_epoch + 1 != scope.control_epoch or scope.deadline_at > binding.expires_at:
        raise BrowserRefused("BROWSER_CREDENTIAL_PAYLOAD_REFUSED")

    async def check():
        scope.remaining()

    async with open_worker_lease(keys, binding, request, payload["envelope"], check=check) as lease:
        lease.expected_target = payload["target"]
        return await executor.fill_credentials(request, lease, scope=scope, check=check)


async def worker_fill_payment_card(executor, payload, *, keys) -> dict:
    """Blind-broker checkout card field fill. Never clicks Pay or Submit."""
    binding = BrowserBinding.model_validate(payload["binding"])
    scope = BrowserExecutionScope.model_validate(payload["scope"])
    request = PaymentCardUseRequest.model_validate(payload["request"])
    if request.control_epoch + 1 != scope.control_epoch or scope.deadline_at > binding.expires_at:
        raise BrowserRefused("BROWSER_PAYMENT_CARD_PAYLOAD_REFUSED")

    async def check():
        scope.remaining()

    async with open_worker_payment_card_lease(
        keys, binding, request, payload["envelope"], check=check
    ) as lease:
        lease.expected_target = payload.get("target")
        return await executor.fill_payment_card(request, lease, scope=scope, check=check)
