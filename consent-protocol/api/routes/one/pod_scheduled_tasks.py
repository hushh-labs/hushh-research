"""Owner controls and one authenticated clock door; no generic agent executor."""

from __future__ import annotations

import asyncio
import logging
import os
import re
import traceback
from typing import Annotated, Literal

from fastapi import APIRouter, Header, HTTPException, Query, Response
from pydantic import Field, model_validator

from api.routes.one.pod_browser import PrivateBrowserRoute
from api.routes.one.pod_session import verified_session
from hushh_mcp.services.pod_browser.contracts import StrictContract
from hushh_mcp.services.pod_sandbox_scheduled_delivery import (
    SandboxScheduledDelivery,
    sandbox_scheduled_delivery_enabled,
)
from hushh_mcp.services.pod_scheduled_contracts import INBOX
from hushh_mcp.services.pod_scheduled_delivery import ResidentScheduledDelivery
from hushh_mcp.services.pod_scheduled_runtime import active_scheduled_tasks
from hushh_mcp.services.pod_scheduled_tasks import ScheduleRefused, ScheduleRequest
from hushh_mcp.services.pod_session_authority import ROLE_APP

logger = logging.getLogger(__name__)
_READ_SOURCES = {
    __name__: "tasks_route",
    "api.routes.one.pod_session": "session_route",
    "hushh_mcp.services.pod_session_authority": "session_authority",
    "hushh_mcp.services.pod_scheduled_authority": "scheduled_grant",
    "hushh_mcp.services.pod_scheduled_runtime": "scheduled_runtime",
    "hushh_mcp.services.pod_scheduled_tasks": "scheduled_tasks",
    "hushh_mcp.services.pod_scheduled_journal": "scheduled_journal",
    "hushh_mcp.services.pod_commit_log": "commit_log",
    "hushh_mcp.services.pod_log_replay": "log_replay",
    "hushh_mcp.services.pod_s3_object_store": "object_store",
    "hushh_mcp.services.pod_role": "pod_role",
}
_READ_ERROR_TYPES = frozenset(
    {
        "ImportError",
        "ModuleNotFoundError",
        "KeyError",
        "TypeError",
        "ValueError",
        "TimeoutError",
        "ValidationError",
        "PodLogConflict",
        "PodLogFenced",
        "PodLogTampered",
        "PodMultiCloudStorageError",
    }
)
_RUN_STATES = frozenset(
    {
        "scheduled",
        "running",
        "pending_delivery",
        "needs_review",
        "completed",
        "outcome_uncertain",
        "paused",
        "cancelling",
        "cancelled",
    }
)
# Only these fixed diagnostics are safe to include in shared worker logs.
# Fixed labels contain no owner information. Full internal codes resemble owner
# identifiers and are redacted by the Pod's shared logging filter.
_WORKER_DIAGNOSTICS = {
    "SCHEDULE_AUTHORITY_CHANGED": "authority_changed",
    "SCHEDULE_CONTINUATION_CHANGED": "continuation_changed",
    "SCHEDULE_CHECKPOINT_BINDING_REFUSED": "binding_refused",
    "SCHEDULE_CHECKPOINT_CONTROL_UNSUPPORTED": "unsupported_control",
    "SCHEDULE_CHECKPOINT_LEASE_EXPIRED": "lease_expired",
    "SCHEDULE_CHECKPOINT_MEDIA_UNSUPPORTED": "unsupported_media",
    "SCHEDULE_DISPATCH_OUTCOME_UNCERTAIN": "dispatch_uncertain",
    "SCHEDULE_MODEL_CHANGED": "model_changed",
    "SCHEDULE_NOTICE_AWAITING_SETTLEMENT": "notice_waiting_for_run",
    "SCHEDULE_NOTICE_PUBLISH_UNAVAILABLE": "notice_publish_unavailable",
    "SCHEDULE_RECOVERY_INVALID": "invalid_recovery",
    "SCHEDULE_REVISION_CONFLICT": "revision_conflict",
    "SCHEDULE_REVIEW_EXPIRED": "review_expired",
    "SCHEDULE_REVIEW_TERMS_CHANGED": "review_terms_changed",
    "SCHEDULE_GOAL_LINK_UNAVAILABLE": "goal_unavailable",
    "SCHEDULE_SESSION_REVISION_CONFLICT": "session_conflict",
    "SCHEDULE_TASK_OUTPUT_REFUSED": "output_refused",
    "SCHEDULE_TASK_TERMINAL_MISSING": "missing_terminal",
}


def no_store(response: Response):
    response.headers["Cache-Control"] = "no-store, private"


class PrivateScheduleRoute(PrivateBrowserRoute):
    validation_refusal_code = "SCHEDULE_REQUEST_INVALID"

    def get_route_handler(self):
        handler = super().get_route_handler()

        async def private_handler(request):
            try:
                result = await handler(request)
            except HTTPException as exc:
                exc.headers = {**(exc.headers or {}), "Cache-Control": "no-store, private"}
                raise
            no_store(result)
            return result

        return private_handler


router = APIRouter(
    prefix="/api/one/pod/tasks", tags=["personal-agent"], route_class=PrivateScheduleRoute
)


def refused(exc: ScheduleRefused):
    status = (
        403
        if "GRANT" in exc.code
        else 503
        if any(
            x in exc.code
            for x in ("UNAVAILABLE", "UNQUALIFIED", "NOT_CONFIGURED", "UNCONFIRMED", "FAILED")
        )
        else 409
    )
    detail = {"code": exc.code}
    if exc.schedule_id:
        detail["schedule_id"] = exc.schedule_id
    return HTTPException(status, detail=detail)


def owner(authorization, *, write=False):
    authority, claims = verified_session(
        authorization, role=ROLE_APP, scope="pod.act" if write else "pod.status"
    )
    runtime = active_scheduled_tasks()
    if claims["user_id"] != runtime.access.owner_id or authority.hushh_id != runtime.access.pod_id:
        raise HTTPException(403, detail={"code": "SCHEDULE_OWNER_REFUSED"})

    async def caller_check():
        current, fresh = verified_session(
            authorization, role=ROLE_APP, scope="pod.act" if write else "pod.status"
        )
        if current is not authority or any(
            fresh.get(key) != claims.get(key) for key in ("user_id", "subject_id", "version")
        ):
            raise HTTPException(403, detail={"code": "SCHEDULE_CALLER_CHANGED"})

    return runtime, claims, caller_check


def recurrence_controls_available(runtime, authorization, *, write=False) -> bool:
    authority, _ = verified_session(
        authorization, role=ROLE_APP, scope="pod.act" if write else "pod.status"
    )
    return sandbox_scheduled_delivery_enabled(authority.environment) and isinstance(
        runtime.delivery, SandboxScheduledDelivery
    )


@router.get("")
async def list_tasks(
    response: Response,
    authorization: str | None = Header(default=None),
    result_for: Annotated[str | None, Query(pattern=r"^schedule_[a-f0-9]{32}$")] = None,
    occurrence_id: Annotated[str | None, Query(pattern=r"^[a-f0-9]{32}$")] = None,
    occurrences_for: Annotated[str | None, Query(pattern=r"^schedule_[a-f0-9]{32}$")] = None,
    goal_for: Annotated[str | None, Query(pattern=r"^[A-Za-z0-9_.:-]{1,128}$")] = None,
):
    no_store(response)
    stage = "owner"
    try:
        runtime, claims, caller_check = owner(authorization)
        if goal_for is not None:
            stage = "goal_schedules"
            if any(value is not None for value in (occurrences_for, result_for, occurrence_id)):
                raise HTTPException(422, detail={"code": "SCHEDULE_REQUEST_INVALID"})
            verified_session(authorization, role=ROLE_APP, scope="pkm.read")
            tasks = await runtime.list(goal_id=goal_for)
            await caller_check()
            verified_session(authorization, role=ROLE_APP, scope="pkm.read")
            return {"goal_id": goal_for, "tasks": tasks}
        if occurrences_for is not None:
            stage = "occurrence_options"
            if result_for is not None or occurrence_id is not None:
                raise HTTPException(422, detail={"code": "SCHEDULE_REQUEST_INVALID"})
            if not recurrence_controls_available(runtime, authorization):
                raise ScheduleRefused("SCHEDULE_OCCURRENCE_UNAVAILABLE")
            verified_session(authorization, role=ROLE_APP, scope="pkm.read")
            options = await runtime.occurrence_options(occurrences_for)
            await caller_check()
            return {"occurrence_options": options}
        if result_for is not None or occurrence_id is not None:
            stage = "result"
            if result_for is None or occurrence_id is None:
                raise HTTPException(422, detail={"code": "SCHEDULE_RESULT_REQUEST_INVALID"})
            authority, _ = verified_session(authorization, role=ROLE_APP, scope="pkm.read")
            if not sandbox_scheduled_delivery_enabled(authority.environment):
                raise HTTPException(404, detail={"code": "SCHEDULE_RESULT_UNAVAILABLE"})
            result = await scheduled_run_result(
                runtime,
                result_for,
                occurrence_id,
                allow_earlier_incarnation=authority.environment == "dev",
            )
            await caller_check()
            verified_session(authorization, role=ROLE_APP, scope="pkm.read")
            return {"result": result}
        code = None
        authorization_limit_at = None
        stage = "grant"
        try:
            runtime.delivery.require_ready()
            authorization_limit_at = await runtime.check_grant(
                {
                    "subject_id": claims["subject_id"],
                    "version": claims["version"],
                    "scopes": ["pod.act"],
                }
            )
        except ScheduleRefused as exc:
            code = exc.code
        stage = "list"
        # Older clients reject the entire list on an unknown capability.
        tasks = [task for task in await runtime.list() if task["capability"] != INBOX]
        stage = "session_recheck"
        await caller_check()
        recurrence_available = code is None and recurrence_controls_available(
            runtime, authorization
        )
        return {
            "available": code is None,
            "code": code,
            "goal_links_available": code is None
            and "agent_one.execute_task.v1" in runtime.capabilities
            and "pkm.read" in claims.get("scopes", ()),
            "templates": sorted(runtime.capabilities) if code is None else [],
            "repeat_modes": ["once", "daily", "weekly", "monthly"] if code is None else [],
            # Any approved email, not only a tracked follow-up reply.
            "mail_send_later": code is None
            and "agent_email.send_followup.v1" in runtime.capabilities,
            # An older agent holds files in memory only, and refuses to schedule them.
            "mail_send_later_files": code is None
            and "agent_email.send_followup.v1" in runtime.capabilities,
            "run_now_available": code is None,
            "reschedule_next_available": code is None,
            "recurrence_controls_available": recurrence_available,
            "monthly_last_day_available": recurrence_available,
            "occurrence_options_available": recurrence_available
            and "pkm.read" in claims.get("scopes", ()),
            "files_via_schedule": code is None
            and isinstance(runtime.delivery, (SandboxScheduledDelivery, ResidentScheduledDelivery)),
            "authorization_limit_at": authorization_limit_at,
            "tasks": tasks,
        }
    except ScheduleRefused as exc:
        raise refused(exc) from None
    except HTTPException:
        raise
    except Exception as exc:
        # A fixed source label and line locate the failing call. No messages, paths or locals.
        site, line = "unknown", 0
        for frame, lineno in traceback.walk_tb(exc.__traceback__):
            source = _READ_SOURCES.get(frame.f_globals.get("__name__", ""))
            if source is not None:
                site, line = source, lineno
        kind = type(exc).__name__
        logger.error(
            "pod.schedule_read_failed stage=%s kind=%s site=%s line=%d",
            stage,
            kind if kind in _READ_ERROR_TYPES else "unexpected",
            site,
            line,
        )
        raise


async def scheduled_run_result(
    runtime, schedule_id: str, occurrence_id: str, *, allow_earlier_incarnation: bool = False
) -> dict:
    from google.adk.sessions import Session

    from hushh_mcp.one_adk.scheduled_one_result import native_task_outputs
    from hushh_mcp.services.pod_scheduled_checkpoint import (
        ScheduledCheckpoint,
        validate_schedule_checkpoint,
    )

    try:
        occurrence = await runtime.journal.read_settled_occurrence(
            schedule_id, occurrence_id, allow_earlier_incarnation=allow_earlier_incarnation
        )
        row = occurrence.checkpoint_row
        if row is None or row["capability"] != "agent_one.execute_task.v1":
            raise ValueError("Missing scheduled model result")
        checkpoint = ScheduledCheckpoint.model_validate(row["checkpoint"])
        validate_schedule_checkpoint(row, checkpoint)
        session = Session.model_validate(checkpoint.session)
        outputs = native_task_outputs(session)
    except (ValueError, TypeError, ScheduleRefused):
        raise HTTPException(404, detail={"code": "SCHEDULE_RESULT_UNAVAILABLE"}) from None
    output = next(iter(outputs.values()), {}).get("output")
    expected = "completed" if occurrence.state == "completed" else "blocked"
    if not output or output["outcome"] != expected:
        raise HTTPException(404, detail={"code": "SCHEDULE_RESULT_UNAVAILABLE"})
    result = {"outcome": expected, "summary": output["summary"]}
    if any(
        call.name == "propose_scheduled_checkpoint_note"
        for event in session.events
        for call in event.get_function_calls()
    ):
        notes = await runtime.journal.proposals.saved_checkpoint_notes(
            owner_id=row["owner_id"], occurrence_id=occurrence_id
        )
        if notes:
            return {**result, "checkpoint_notes": notes}
    return result


@router.post("")
async def create_task(
    body: ScheduleRequest, response: Response, authorization: str | None = Header(default=None)
):
    no_store(response)
    try:
        runtime, claims, caller_check = owner(authorization, write=True)
        if (
            body.missed_run_policy is not None or body.monthly_rule is not None
        ) and not recurrence_controls_available(runtime, authorization, write=True):
            raise ScheduleRefused("SCHEDULE_OCCURRENCE_UNAVAILABLE")
        result = await runtime.create(
            body,
            grant={"subject_id": claims["subject_id"], "version": claims["version"]},
            caller_check=caller_check,
            require_background_access=True,
        )
        await caller_check()
        return result
    except ScheduleRefused as exc:
        raise refused(exc) from None


class Control(StrictContract):
    schedule_id: str = Field(pattern=r"^schedule_[a-f0-9]{32}$")
    revision: int = Field(ge=1)
    operation: Literal[
        "pause",
        "resume",
        "cancel",
        "skip_next",
        "run_now",
        "reschedule_next",
        "skip_occurrence",
        "reschedule_occurrence",
        "approve_again",
    ]
    confirmed: bool = False
    run_at: int | None = Field(default=None, gt=0, le=253402300799)
    original_run_at: int | None = Field(default=None, gt=0, le=253402300799)


@router.post("/control")
async def control_task(
    body: Control, response: Response, authorization: str | None = Header(default=None)
):
    no_store(response)
    try:
        runtime, claims, caller_check = owner(authorization, write=True)
        if body.operation in {
            "skip_occurrence",
            "reschedule_occurrence",
        } and not recurrence_controls_available(runtime, authorization, write=True):
            raise ScheduleRefused("SCHEDULE_OCCURRENCE_UNAVAILABLE")
        if body.operation in {"skip_occurrence", "reschedule_occurrence"}:
            verified_session(authorization, role=ROLE_APP, scope="pkm.read")
        result = await runtime.control(
            **body.model_dump(exclude_none=True),
            caller_check=caller_check,
            require_background_access=True,
            caller_grant={"subject_id": claims["subject_id"], "version": claims["version"]},
        )
        await caller_check()
        return result
    except ScheduleRefused as exc:
        raise refused(exc) from None


class Wake(StrictContract):
    schedule_id: str = Field(pattern=r"^schedule_[a-f0-9]{32}$")
    revision: int = Field(ge=1)
    occurrence_id: str = Field(pattern=r"^[a-f0-9]{32}$")
    notice_only: bool = False


class ReviewOccurrence(StrictContract):
    schedule_id: str = Field(pattern=r"^schedule_[a-f0-9]{32}$")
    revision: int = Field(ge=1)
    occurrence_id: str = Field(pattern=r"^[a-f0-9]{32}$")


class Review(ReviewOccurrence):
    pending_handle: str | None = Field(
        default=None, pattern=r"^one_secret_ref:[A-Za-z0-9_-]{32}$", repr=False
    )


class Approval(StrictContract):
    directiveId: str | None = Field(default=None, pattern=r"^dir_[a-f0-9]{32}$")
    proposalId: str | None = Field(
        default=None, pattern=r"^(?:gcal|gmod|gdrv|gsbx)_[A-Za-z0-9_-]{16,64}$"
    )
    connectorId: str = Field(pattern=r"^[A-Za-z0-9_-]{1,128}$")
    toolName: str = Field(min_length=3, max_length=128)
    pendingHandle: str = Field(pattern=r"^one_secret_ref:[A-Za-z0-9_-]{32}$", repr=False)
    receipt: str = Field(pattern=r"^[A-Za-z0-9_-]{32,128}$", repr=False)

    @model_validator(mode="after")
    def _validate_target(self):
        from hushh_mcp.one_adk.scheduled_action_approval import SCHEDULED_POD_ACTION_TOOLS

        has_directive = self.directiveId is not None
        has_proposal = self.proposalId is not None
        if has_directive == has_proposal:
            raise ValueError("Provide exactly one of directiveId or proposalId")
        if has_directive and re.fullmatch(r"^mcp_[a-f0-9]{40}$", self.toolName) is None:
            raise ValueError("External connector approvals require an mcp_* toolName")
        if has_proposal and self.toolName not in SCHEDULED_POD_ACTION_TOOLS:
            raise ValueError("Unsupported first-party scheduled action toolName")
        return self


class Continue(ReviewOccurrence):
    pending_handle: str = Field(pattern=r"^one_secret_ref:[A-Za-z0-9_-]{32}$", repr=False)
    confirmation_id: str = Field(min_length=1, max_length=256)
    approval: Approval = Field(repr=False)


def review_refused(exc):
    from hushh_mcp.services.action_directive_ledger import ActionDirectiveAuthorityError
    from hushh_mcp.services.external_mcp_client import ExternalMcpError

    if isinstance(exc, ScheduleRefused):
        return refused(exc)
    if isinstance(exc, ExternalMcpError):
        return HTTPException(exc.status_code, detail={"code": exc.code})
    if isinstance(exc, ActionDirectiveAuthorityError):
        return HTTPException(409, detail={"code": "SCHEDULE_REVIEW_REFUSED"})
    raise exc


@router.post("/review")
async def review_task(
    body: Review, response: Response, authorization: str | None = Header(default=None)
):
    from hushh_mcp.services.action_directive_ledger import ActionDirectiveAuthorityError
    from hushh_mcp.services.external_mcp_client import ExternalMcpError
    from hushh_mcp.services.pod_scheduled_review import review_scheduled_call

    no_store(response)
    try:
        runtime, claims, caller_check = owner(authorization, write=True)
        authority, _ = verified_session(authorization, role=ROLE_APP, scope="pkm.read")
        if body.pending_handle is None and not sandbox_scheduled_delivery_enabled(
            authority.environment
        ):
            raise HTTPException(404, detail={"code": "SCHEDULE_REVIEW_UNAVAILABLE"})
        return await review_scheduled_call(
            runtime,
            authority=authority,
            claims=claims,
            caller_check=caller_check,
            **body.model_dump(),
        )
    except (ScheduleRefused, ActionDirectiveAuthorityError, ExternalMcpError) as exc:
        raise review_refused(exc) from None


_EXECUTION_SOURCES = {
    **_READ_SOURCES,
    "hushh_mcp.services.pod_action_proposals": "proposals",
    "hushh_mcp.services.pod_scheduled_runner": "runner",
    "hushh_mcp.services.pod_scheduled_lease": "lease",
    "hushh_mcp.services.pod_scheduled_continuation": "checkpoint",
    "hushh_mcp.one_adk.scheduled_action_approval": "approval",
    "hushh_mcp.one_adk.scheduled_session_service": "session",
    "hushh_mcp.one_adk.scheduled_one_execution": "execution",
    "hushh_mcp.services.pod_scheduled_notices": "notice",
    "hushh_mcp.services.pod_sandbox_scheduled_delivery": "delivery",
    "hushh_mcp.runtime_providers.lifecycle": "cleanup",
}
_EXECUTION_ERRORS = _READ_ERROR_TYPES | {
    "RuntimeError",
    "PermissionError",
    "ClientError",
    "ServerError",
    "AttributeError",
    "ActionDirectiveAuthorityError",
    "ScheduleRefused",
}


def _log_execution_failure(exc: Exception, *, worker: bool = False) -> None:
    # ADK can wrap tool failures. Never log provider text, arguments, IDs or frames.
    site, line = "unknown", 0
    cause: BaseException = exc
    for _ in range(3):
        for frame, lineno in traceback.walk_tb(cause.__traceback__):
            source = _EXECUTION_SOURCES.get(frame.f_globals.get("__name__", ""))
            if source is not None:
                site, line = source, lineno
        if cause.__cause__ is None:
            break
        cause = cause.__cause__
    kind = type(cause).__name__
    logger.error(
        "pod.schedule_worker_failed kind=%s site=%s line=%d"
        if worker
        else "pod.schedule_resume_failed kind=%s site=%s line=%d",
        kind if kind in _EXECUTION_ERRORS else "unexpected",
        site,
        line,
    )


@router.post("/continue")
async def continue_task(
    body: Continue, response: Response, authorization: str | None = Header(default=None)
):
    from hushh_mcp.services.action_directive_ledger import ActionDirectiveAuthorityError
    from hushh_mcp.services.external_mcp_client import ExternalMcpError
    from hushh_mcp.services.pod_scheduled_contracts import ScheduledContinuation

    no_store(response)
    try:
        runtime, claims, caller_check = owner(authorization, write=True)
        result = await runtime.runner.continue_review(
            body.schedule_id,
            body.revision,
            body.occurrence_id,
            ScheduledContinuation(
                body.pending_handle,
                body.confirmation_id,
                body.approval.model_dump(exclude_none=True),
            ),
            caller_check=caller_check,
            caller_grant={"subject_id": claims["subject_id"], "version": claims["version"]},
        )
        await caller_check()
        return result
    except (ScheduleRefused, ActionDirectiveAuthorityError, ExternalMcpError) as exc:
        if isinstance(exc, ScheduleRefused):
            logger.warning(
                "pod.schedule_continuation_refused reason=%s",
                _WORKER_DIAGNOSTICS.get(exc.code, "other"),
            )
        elif isinstance(exc, ActionDirectiveAuthorityError):
            logger.warning("pod.schedule_continuation_refused reason=action_authority_refused")
        raise review_refused(exc) from None
    except HTTPException:
        raise
    except Exception as exc:
        _log_execution_failure(exc)
        raise


@router.post("/worker")
async def task_worker(
    body: Wake, response: Response, authorization: str | None = Header(default=None)
):
    from hushh_mcp.services.pod_files.jobs import worker_origin
    from hushh_mcp.services.pod_owner_cloud import hosted_ace_runtime
    from hushh_mcp.services.pod_sandbox_scheduled_delivery import sandbox_worker_email
    from hushh_mcp.services.scheduler_identity import (
        SchedulerIdentityError,
        verify_scheduler_request,
    )

    no_store(response)
    try:
        sandbox = hosted_ace_runtime()
        caller = (
            sandbox_worker_email() if sandbox else os.getenv("POD_FILES_WORKER_SERVICE_ACCOUNT", "")
        )
        await asyncio.to_thread(
            verify_scheduler_request,
            authorization_header=authorization,
            audience=worker_origin(),
            allowed_emails=(caller,),
        )
        runtime = active_scheduled_tasks()
        result = await (
            runtime.run(body.schedule_id, body.revision, body.occurrence_id, notice_only=True)
            if body.notice_only
            else runtime.run(body.schedule_id, body.revision, body.occurrence_id)
        )
        # The count of runs that ended normally. Without it failures have no rate.
        state = result.get("state")
        logger.info(
            "pod.schedule_run state=%s notice=%s",
            state if state in _RUN_STATES else "other",
            body.notice_only,
        )
        return {"state": result["state"]} if sandbox else result
    except SchedulerIdentityError:
        raise HTTPException(403, detail={"code": "SCHEDULE_WORKER_REFUSED"}) from None
    except ScheduleRefused as exc:
        reason = _WORKER_DIAGNOSTICS.get(exc.code, "other")
        logger.warning("pod.schedule_worker_refused reason=%s", reason)
        raise refused(exc) from None
    except HTTPException:
        raise
    except Exception as exc:
        _log_execution_failure(exc, worker=True)
        raise
