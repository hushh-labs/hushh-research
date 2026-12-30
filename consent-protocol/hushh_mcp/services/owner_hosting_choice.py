"""Pre-vault cloud setup completion marker for Private Pod placements.

Legacy Shared Hosting runtime selection and writes have been completely removed.
Every Private Pod placement (Confidential Sandbox and Bring Your Own Cloud)
records completion of the ``cloud`` setup step via ``write_cloud_setup_marker``.
"""

from __future__ import annotations

import logging

logger = logging.getLogger(__name__)


async def write_cloud_setup_marker(user_id: str) -> bool:
    """Record that this person finished the "where does my agent live" step.

    Server-written, never client-asserted: a marker that can exist without a real,
    recorded decision is a gate that does nothing. Every Private Pod door
    (Confidential Sandbox, Hussh Pods, or a recorded own cloud) satisfies the setup
    hub's one ``cloud`` capability marker through this same write.
    Return whether the stored state confirms the marker. A failed write can
    be retried independently of the recorded placement.
    """
    try:
        from hushh_mcp.onboarding_contract import normalize_setup_capability_ids
        from hushh_mcp.services.vault_keys_service import VaultKeysService

        service = VaultKeysService()
        current = await service.read_setup_capability_ids(user_id)
        if "cloud" in current:
            return True
        updated = await service.update_pre_vault_state(
            user_id=user_id,
            setup_capability_ids=normalize_setup_capability_ids([*current, "cloud"]),
        )
        return "cloud" in (updated.get("setupCapabilityIds") or [])
    except Exception:  # noqa: BLE001 - the placement is recorded; the marker can be retried
        logger.warning("one_cloud_choice.marker_write_failed", exc_info=True)
        return False


__all__ = [
    "write_cloud_setup_marker",
]
