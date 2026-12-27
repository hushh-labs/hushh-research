"""Tell delegation which site a shared credential belongs to. Not mounted yet.

Wrap the owner's vault write, and only for a credential that is shared or is
being unshared. The site of a private credential must never reach the server:

    with origins.saving(owner_id, credential_id, origin=origin, shared=shared, unlocked=unlocked):
        save_to_vault()

Call it inside the vault's own per-credential write order, so two devices
cannot finish in the opposite order and leave the older site in place.
"""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from uuid import UUID

from .contracts import _canonical_origin, delegation_enabled
from .repository import DelegationRepository


class VaultOriginSyncHook:
    def __init__(self, repository: DelegationRepository) -> None:
        self._repository = repository

    @contextmanager
    def saving(
        self,
        owner_id: UUID,
        credential_id: UUID,
        *,
        origin: str | None,
        shared: bool,
        unlocked: bool,
    ) -> Iterator[bool]:
        """Yield whether the credential will be available to delegation afterwards.

        The old site is withdrawn before the write, so a new password can never be
        used on the previous site. A failed write leaves the credential unavailable.
        """
        publish = (
            delegation_enabled()
            and shared is True
            and unlocked is True
            and origin is not None
            and _canonical_origin(origin)
        )
        self.deleted(owner_id, credential_id)
        yield publish
        if publish:
            self._repository.save_credential_origin(owner_id, credential_id, origin)

    def deleted(self, owner_id: UUID, credential_id: UUID) -> None:
        """Withdraw a credential. Works with the feature off, like every other stop."""
        self._repository.save_credential_origin(owner_id, credential_id, None)
