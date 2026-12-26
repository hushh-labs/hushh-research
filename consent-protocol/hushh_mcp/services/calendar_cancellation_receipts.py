"""Durable sealed Schedule cancellation receipts in the existing Calendar review store."""

from __future__ import annotations

import hashlib
import json
from typing import Any

from hushh_mcp.services.calendar_booking_store import BookingStore, Seal


def _namespace(account_id: str, subject: str) -> str:
    scoped = json.dumps([account_id, subject]).encode()
    return "meeting-cancellation-v1-" + hashlib.sha256(scoped).hexdigest() + "-"


class CancellationReceipts:
    """The namespace keeps one-time booking reviews and cancellation receipts independent."""

    def __init__(self, store: BookingStore | None = None) -> None:
        self._store = store or BookingStore()

    async def prepare(
        self, *, owner: str, account_id: str, proposal_id: str, receipt: dict[str, Any]
    ) -> str:
        subject = receipt["provider_subject"]
        receipt_id = _namespace(account_id, subject) + proposal_id
        async with self._store.session(owner, write=True) as records:
            await records.put(
                "review",
                {**receipt, "id": receipt_id, "event_id": receipt["id"], "executed": False},
            )
        return receipt_id

    async def settle(self, *, owner: str, receipt_id: str, executed: bool) -> None:
        async with self._store.session(owner, write=True) as records:
            if executed:
                receipt = await records.get("review", receipt_id)
                await records.put("review", {**receipt, "executed": True})
            else:
                await records.remove("review", receipt_id)

    async def list(self, *, owner: str, account_id: str, subject: str) -> list[dict[str, Any]]:
        prefix = _namespace(account_id, subject)
        async with self._store.session(owner) as records:
            rows = await records.conn.fetch(
                """SELECT record_id, sealed FROM calendar_booking_records
                   WHERE user_id=$1 AND kind='review' AND starts_with(record_id,$2)
                     AND retire_at IS NULL""",
                owner,
                prefix,
            )
            receipts = []
            for row in rows:
                purpose = records.purpose("review", row["record_id"])
                receipt = Seal._open(row["sealed"], purpose, max_length=262144)["value"]
                if receipt.pop("provider_subject", None) == subject:
                    receipt["id"] = receipt.pop("event_id")
                    receipts.append(receipt)
            return receipts
