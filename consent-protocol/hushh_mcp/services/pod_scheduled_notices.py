"""Publish a sealed occurrence's generic update without claiming its work."""

from __future__ import annotations

import asyncio
import hashlib
from typing import Literal

from hushh_mcp.services.pod_sandbox_scheduled_delivery import SandboxScheduledDelivery
from hushh_mcp.services.pod_scheduled_contracts import INBOX, ScheduleRefused, occurrence_id
from hushh_mcp.services.pod_scheduled_journal import ScheduledTaskJournal, SettledOccurrence
from hushh_mcp.services.pod_scheduled_recurrence import update_ended_approval
from hushh_mcp.services.scheduled_run_notice import (
    NOTICE_PATH,
    ScheduledRunNotice,
    scheduled_run_notices_enabled,
)


class ScheduledRunNotices:
    def __init__(self, journal: ScheduledTaskJournal, delivery: SandboxScheduledDelivery):
        self.journal = journal
        self.delivery = delivery

    async def arm_after_approval(self, row: dict, occurrence: str) -> None:
        if scheduled_run_notices_enabled():
            await self.delivery.offer_notice_repair(
                row["id"],
                row["revision"],
                occurrence,
                int(self.journal.clock()) + 60,
            )

    async def publish(
        self, schedule_id: str, occurrence: str, *, after_revision: int | None = None
    ) -> None:
        if not scheduled_run_notices_enabled():
            return
        target = SettledOccurrence(schedule_id, occurrence)
        rows, _ = await self.journal.snapshot(settled_occurrence=target, background=True)
        row = rows.get(schedule_id)
        if not row or row["capability"] == INBOX:
            return
        if row["incarnation"] != self.journal.access.incarnation:
            await self._ask_for_approval(row, occurrence)
            return
        last = row.get("last_run") or {}
        now = self.journal.clock()
        live_claim = (
            last.get("id") == occurrence
            and last.get("state") == "running"
            and (last.get("lease_until") or 0) > now
        )
        awaiting_continuation = (
            after_revision is not None
            and row["revision"] <= after_revision
            and row["state"] == "needs_review"
            and last.get("id") == occurrence
        )
        if row["authorization_expires_at"] > now and (live_claim or awaiting_continuation):
            raise ScheduleRefused("SCHEDULE_NOTICE_AWAITING_SETTLEMENT")

        run = target.receipt
        if not run or not run.get("finished_at"):
            return
        state = run["state"]
        outcome: Literal["completed", "failed"] | None = None
        transition: Literal["finished", "review"]
        if state == "needs_review":
            if last.get("id") != occurrence or not self.journal.view(row).get("review_available"):
                return
            try:
                await self.journal.check_horizon(row)
            except ScheduleRefused:
                return
            pending_handle = next(iter(row["checkpoint"]["pending"]))
            transition = "review"
            marker = hashlib.sha256(pending_handle.encode()).hexdigest()[:32]
        elif state == "completed":
            transition, marker, outcome = "finished", occurrence, "completed"
        elif state == "failed":
            transition, marker, outcome = "finished", occurrence, "failed"
        else:
            return
        await self._send(
            ScheduledRunNotice(
                schedule_id=schedule_id,
                occurrence_id=occurrence,
                transition_id=marker,
                transition=transition,
                outcome=outcome,
                settled_at=run["finished_at"],
            )
        )

    async def _ask_for_approval(self, row: dict, occurrence: str) -> None:
        """An agent update ended this approval. Say so once, instead of skipping in silence."""
        now = int(self.journal.clock())
        incarnation = self.journal.access.incarnation
        if occurrence != occurrence_id(
            row["id"], row["delivery_revision"], row["next_run_at"]
        ) or not update_ended_approval(row, incarnation, now):
            return
        await self._send(
            ScheduledRunNotice(
                schedule_id=row["id"],
                occurrence_id=occurrence,
                transition_id=hashlib.sha256(f"approval:{incarnation}".encode()).hexdigest()[:32],
                transition="review",
                settled_at=now,
            )
        )

    async def _send(self, notice: ScheduledRunNotice) -> None:
        from hushh_mcp.services.pod_hub_client import PodHubClient, PodHubUnavailable

        try:
            await self.journal.check_background()
            response = await asyncio.to_thread(
                PodHubClient().post,
                NOTICE_PATH,
                json=notice.model_dump(exclude_none=True),
                allow_redirects=False,
            )
        except PodHubUnavailable:
            raise ScheduleRefused("SCHEDULE_NOTICE_PUBLISH_UNAVAILABLE") from None
        if response.status_code != 204:
            raise ScheduleRefused("SCHEDULE_NOTICE_PUBLISH_UNAVAILABLE")
