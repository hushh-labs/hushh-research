"""Committed full-account deletion releases a verified phone to the next OTP claim."""

from typing import Any, Iterable

from hushh_mcp.services.account_deletion_lifecycle_service import account_deletion_user_hash
from hushh_mcp.services.phone_recovery_state import transaction


async def deleted_full_account_holders(conn: Any, user_ids: Iterable[str]) -> set[str]:
    """Return the holders whose full-account deletion is durably admitted.

    A plain read of committed tombstones: it takes no lifecycle advisory lock,
    so a claim that already holds the per-number lock and its identity row
    locks cannot invert the deletion lock order. Provisional phone-orphan
    intents can be cancelled and therefore never release a binding.
    """
    hashes = {account_deletion_user_hash(uid): uid for uid in user_ids if uid}
    if not hashes:
        return set()
    rows = await conn.fetch(
        """SELECT user_id_hash FROM account_deletion_tombstones
        WHERE user_id_hash = ANY($1::text[]) AND cleanup_intent_kind = 'full_account'""",
        list(hashes),
    )
    return {hashes[row["user_id_hash"]] for row in rows}


async def proof_identity_is_deleted(firebase_uid: str) -> bool:
    """Whether a phone sign-in belongs only to a fully deleted account.

    Full deletion can keep the shared Firebase identity, and that identity keeps
    its phone number. It must not block the next person who proves the number.
    A newer live account generation always wins over an older tombstone.
    """
    async with transaction() as conn:
        live = await conn.fetchval(
            """SELECT retired_at IS NULL FROM account_generations
            WHERE identity_hash=$1 ORDER BY generation DESC LIMIT 1""",
            account_deletion_user_hash(firebase_uid),
        )
        if live is not None:
            return not live
        return bool(await deleted_full_account_holders(conn, [firebase_uid]))
