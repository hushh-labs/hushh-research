"""Hub routing and typed projections for a previously approved private booking."""

import asyncio

from pydantic import AwareDatetime, Field

from hushh_mcp.services.calendar_availability_rules import Model
from hushh_mcp.services.calendar_booking_store import refusal
from hushh_mcp.services.calendar_link_provider import incomplete
from hushh_mcp.services.calendar_pod_booking import (
    MACHINE_PATH,
    Approval,
    GrantAccess,
    Redemption,
    SlotQuery,
    proof_audience,
)
from hushh_mcp.services.pod_migration_transport import PodMigrationTransportError, _post
from hushh_mcp.services.pod_sync_proof import body_digest


class Slot(Model):
    date: str
    start_at: AwareDatetime
    end_at: AwareDatetime


class Openings(Model):
    slots: list[Slot] = Field(max_length=10000)
    day_counts: dict[str, int]
    first_available_date: str | None


class PrivateBookingRelay:
    async def target(self, owner):
        from api.routes.one.pod_relay import _pod_url
        from hushh_mcp.services.personal_agent_registry_repo import PersonalAgentRegistryRepo
        from hushh_mcp.services.pod_access_audit import _owner_binding_denials

        row = await PersonalAgentRegistryRepo().get(owner)
        if not row or _owner_binding_denials(row, None):
            return None
        url = _pod_url(row)
        return (row["hushh_id"], url) if url else None

    async def call(self, owner, operation, body, *, expected_pod=None, target=None):
        target = target or await self.target(owner)
        if not target or (expected_pod is not None and target[0] != expected_pod):
            raise refusal()
        pod_id, url = target
        try:
            result = await asyncio.to_thread(
                _post,
                url,
                f"{MACHINE_PATH}/{operation}",
                pod_id,
                body,
                timeout=25,
                proof_audience=proof_audience(pod_id, operation, body),
            )
        except PodMigrationTransportError as exc:
            if exc.code in {"POD_REFUSED_403", "POD_REFUSED_409", "POD_REFUSED_410"}:
                raise refusal() from None
            raise incomplete() from None
        if await self.target(owner) != target:
            raise refusal()
        return result

    @staticmethod
    def access(link):
        private = link["private_booking"]
        return GrantAccess(
            link_id=link["id"], revision=link["revision"], capability=private["capability"]
        )

    async def check(self, owner, pod_id, approval: Approval, capability: str):
        access = GrantAccess(
            link_id=approval.link_id, revision=approval.revision, capability=capability
        )
        result = await self.call(
            owner, "check", access.model_dump(mode="json"), expected_pod=pod_id
        )
        if result.get("digest") != body_digest(approval.model_dump(mode="json")):
            raise refusal()

    async def openings(self, owner, link, start, end, time_zone, reserved):
        query = SlotQuery(
            **self.access(link).model_dump(),
            start_at=start,
            end_at=end,
            time_zone=time_zone,
            reserved=reserved,
        )
        result = await self.call(
            owner,
            "slots",
            query.model_dump(mode="json"),
            expected_pod=link["private_booking"]["pod_id"],
        )
        return Openings.model_validate(result).model_dump(mode="json")

    async def write(self, owner, link, row, operation):
        if operation != "create":
            raise refusal()
        return await self._redeem(owner, link, row, "create")

    async def recover_create(self, owner, row, *, retry_create=True):
        # Retry the original intent if no claim reached the Pod. Once it has
        # a claim, the exact same request can only perform event readback.
        operation = "create" if retry_create and row["status"] == "creating" else "receipt"
        return await self._redeem(owner, row["snapshot"], row, operation)

    async def meet(self, owner, row):
        return (await self.recover_create(owner, row))["meet"]

    async def _redeem(self, owner, link, row, operation):
        from urllib.parse import urlsplit

        request = Redemption(
            **self.access(link).model_dump(),
            reservation_id=row["id"],
            start_at=row["start_at"],
            end_at=row["end_at"],
            until=row["until"],
            guest=row["guest"],
            operation=operation,
        )
        result = await self.call(
            owner,
            "redeem",
            request.model_dump(mode="json"),
            expected_pod=link["private_booking"]["pod_id"],
        )
        if result.get("expired_unclaimed") is True:
            return {"expired_unclaimed": True}
        meet = result.get("meet")
        if isinstance(meet, str) and len(meet) <= 2048:
            parsed = urlsplit(meet)
            if parsed.scheme == "https" and parsed.netloc == "meet.google.com":
                return {"meet": meet}
        return {"meet": None}
