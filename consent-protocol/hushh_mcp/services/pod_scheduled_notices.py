"""Publish a sealed occurrence's generic update without claiming its work."""

from __future__ import annotations

import asyncio
import hashlib

from hushh_mcp.services.pod_sandbox_scheduled_delivery import SandboxScheduledDelivery
from hushh_mcp.services.pod_scheduled_contracts import ScheduleRefused
from hushh_mcp.services.pod_scheduled_journal import ScheduledTaskJournal, SettledOccurrence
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
        from hushh_mcp.services.pod_hub_client import PodHubClient, PodHubUnavailable

        if not scheduled_run_notices_enabled():
            return
        target = SettledOccurrence(schedule_id, occurrence)
        rows, _ = await self.journal.snapshot(settled_occurrence=target, background=True)
        row = rows.get(schedule_id)
        if not row or row["incarnation"] != self.journal.access.incarnation:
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
        elif state in {"completed", "failed"}:
            transition, marker = "finished", occurrence
        else:
            return
        notice = ScheduledRunNotice(
            schedule_id=schedule_id,
            occurrence_id=occurrence,
            transition_id=marker,
            transition=transition,
            settled_at=run["finished_at"],
        )
        try:
            await self.journal.check_background()
            response = await asyncio.to_thread(
                PodHubClient().post,
                NOTICE_PATH,
                json=notice.model_dump(),
                allow_redirects=False,
            )
        except PodHubUnavailable:
            raise ScheduleRefused("SCHEDULE_NOTICE_PUBLISH_UNAVAILABLE") from None
        if response.status_code != 204:
            raise ScheduleRefused("SCHEDULE_NOTICE_PUBLISH_UNAVAILABLE")
