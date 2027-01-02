"""Typed-chat-only Email hop with exact invocation and live owner authority.

Uses the nonpersisting metadata lane; legacy direct Mail/receipts and reviewed
sending remain separate. Invocation grants no mailbox access by itself.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any, Awaitable, Callable

from hushh_mcp.adk_bridge.contract import (
    A2ADirective,
    A2ATask,
    SpecialistReadResult,
    SpecialistTurnResult,
    require_attenuated_authority,
)
from hushh_mcp.adk_bridge.delegation import validate_first_party_owner_token
from hushh_mcp.hushh_adk.manifest import ManifestLoader
from hushh_mcp.services.connector_feature_admission import connector_feature_enabled
from hushh_mcp.services.email_delegated_read import make_mail_read_offer
from hushh_mcp.services.email_mail_brief import MailBrief

# The label surfaced to the client for delegated turns (SSE start/complete "model").
DELEGATED_MODEL = "one+email"


class EmailAgentA2A:
    def __init__(
        self,
        service: Any = None,
        *,
        require_read: Callable[[A2ATask], Awaitable[None]] | None = None,
        admit_owner: Callable[[str, str], Awaitable[int]] | None = None,
    ) -> None:
        self._require_read = require_read
        self._admit_owner = admit_owner
        if service is not None:
            self._service = service
        else:
            from hushh_mcp.services.email_chat_service import EmailChatService

            self._service = EmailChatService()

    async def handle(self, task: A2ATask) -> SpecialistTurnResult:
        manifest = ManifestLoader.load(
            str(Path(__file__).resolve().parents[1] / "agents" / "email" / "agent.yaml")
        )

        async def require_access() -> None:
            if (
                task.execution_surface != "typed_chat"
                or task.delegate_result is not None
                or task.planned_action is not None
                or not task.conversation_id
                or not manifest.authorities.invocation
            ):
                raise PermissionError("Mail read authority is unavailable")
            for capability in manifest.authorities.invocation:
                require_attenuated_authority(
                    task,
                    required_invocation=capability,
                    expected_tenant_id=task.expected_tenant_id,
                    expected_task_id=task.expected_task_id,
                )
            if not connector_feature_enabled("gmail_chat_reads", task.user_id):
                raise PermissionError("Mail reads are unavailable")
            if self._admit_owner is not None:
                await self._admit_owner(task.user_id, task.consent_token)
            elif await validate_first_party_owner_token(task.user_id, task.consent_token) is None:
                raise PermissionError("Mail owner authority is unavailable")
            if self._require_read is not None:
                await self._require_read(task)

        await require_access()
        out: dict = await self._service.handle_delegated_turn(
            user_id=task.user_id,
            message=task.message or "",
            consent_token=task.consent_token,
            conversation_id=task.conversation_id or "",
            require_access=require_access,
            timezone=task.timezone or "UTC",
            receipt_memory=task.receipt_memory,
            receipt_cursor=task.receipt_cursor,
            read_offer=task.mail_read_offer,
            mail_choices=task.mail_choices,
            require_explicit_latest=True,
            memory_markdown=task.memory_markdown,
            pending_email_draft=task.pending_email_draft,
            page_context=task.email_page,
            supports_email_reviews=task.supports_email_reviews,
            history=task.email_history,
            selected_messages=task.email_selection,
            on_text=task.on_email_text,
        )
        await require_access()
        return _email_result(task, out)


def _email_result(task: A2ATask, out: dict) -> SpecialistTurnResult:
    # A specialist proposal is only a suggestion; One validates it through
    # the generated gateway before anything runs.
    proposal = out.get("directive")
    cursor = out.get("receipt_cursor")
    structured = SpecialistReadResult.model_validate(out["structured"])
    return SpecialistTurnResult(
        conversation_id=task.conversation_id or "",
        text=str(out.get("response") or ""),
        directive=(
            A2ADirective(kind="action", payload=proposal) if isinstance(proposal, dict) else None
        ),
        is_complete=bool(out.get("isComplete", True)),
        state_changed=bool(out.get("stateChanged", False)),
        model=DELEGATED_MODEL,
        structured=structured,
        email_page=out.get("email_page"),
        performance=out.get("performance"),
        email_selection=out.get("email_selection"),
        continuation=cursor if isinstance(cursor, dict) else None,
        mail_read_offer=(
            make_mail_read_offer(
                out.get("offer"),
                owner_id=task.user_id,
                conversation_id=task.conversation_id or "",
            )
            if structured.status == "ok"
            else None
        ),
        mail_brief=(
            MailBrief.model_validate(out["brief"]).model_dump(mode="json")
            if structured.status == "ok" and isinstance(out.get("brief"), dict)
            else None
        ),
        mail_cards=(out.get("cards") or None) if structured.status == "ok" else None,
        mail_rows=(out.get("rows") or None) if structured.status == "ok" else None,
        reading_is_all=structured.status == "ok" and out.get("reading_is_all") is True,
        saved_brief=structured.status == "ok" and out.get("saved_brief") is True,
        filtered_view=structured.status == "ok" and out.get("filtered_view") is True,
        more_mail=structured.status == "ok" and out.get("more_mail") is True,
        drive_links=(out.get("drive_links") or None) if structured.status == "ok" else None,
    )


_singleton: EmailAgentA2A | None = None


def get_email_a2a() -> EmailAgentA2A:
    global _singleton
    if _singleton is None:
        _singleton = EmailAgentA2A()
    return _singleton
