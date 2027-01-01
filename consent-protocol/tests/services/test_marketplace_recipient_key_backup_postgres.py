# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""One recipient key for all of an owner's devices, against real PostgreSQL."""

from __future__ import annotations

from pathlib import Path

import asyncpg

from hushh_mcp.services.marketplace_request_service import MarketplaceRequestService
from tests.services.test_external_connector_lifecycle_postgres import (  # noqa: F401
    connector_postgres_url,
)

MIGRATION = Path(__file__).resolve().parents[2] / "db/migrations/080_marketplace_recipient_keys.sql"
SEALED = {"ciphertext": "sealed", "iv": "iv", "tag": "tag", "algorithm": "aes-256-gcm"}


def _public_key(name: str) -> dict[str, str]:
    return {"kty": "EC", "crv": "P-256", "x": name, "y": name}


async def test_the_sealed_key_stays_findable_and_private_to_its_owner(connector_postgres_url):  # noqa: F811
    url = connector_postgres_url.set(drivername="postgresql")
    pool = await asyncpg.create_pool(url.render_as_string(hide_password=False), min_size=1)
    try:
        await pool.execute(MIGRATION.read_text(encoding="utf-8"))
        service = MarketplaceRequestService()
        service._pool = pool

        async def register(name: str, sealed: dict | None = None) -> dict:
            return await service.register_recipient_key(
                user_id="buyer",
                key_id=f"{name}-key",
                public_key_jwk=_public_key(name),
                encrypted_private_key=sealed,
            )

        await register("shared")
        assert await service.get_recipient_key_backup(user_id="buyer") is None

        registered = await register("shared", SEALED)
        assert "encryptedPrivateKey" not in registered
        backup = await service.get_recipient_key_backup(user_id="buyer")
        assert backup["keyId"] == "shared-key"
        assert backup["active"] is True
        assert backup["encryptedPrivateKey"] == SEALED
        assert await service.get_recipient_key_backup(user_id="someone-else") is None

        # An older app makes its own key active. The shared one can still be found.
        await register("older-app")
        backup = await service.get_recipient_key_backup(user_id="buyer")
        assert (backup["keyId"], backup["active"]) == ("shared-key", False)

        # Making it active again without the sealed half keeps the sealed half.
        await register("shared")
        backup = await service.get_recipient_key_backup(user_id="buyer")
        assert (backup["active"], backup["encryptedPrivateKey"]) == (True, SEALED)
    finally:
        await pool.close()
