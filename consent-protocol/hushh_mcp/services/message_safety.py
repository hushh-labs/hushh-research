"""Only verified inbound messages can produce a safety action. No message body leaves chat."""

from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, model_validator

from hushh_mcp.services.support_email_service import (
    SupportEmailDeliveryUncertainError,
    SupportEmailNotConfiguredError,
    SupportEmailSendError,
    get_support_email_service,
)


class MessageSafetyAction(BaseModel):
    model_config = ConfigDict(extra="forbid")
    message_id: UUID = Field(alias="messageId")
    action: Literal["report", "block"]
    reason: Literal["spam", "harassment", "inappropriate", "other"] | None = None

    @model_validator(mode="after")
    def check_reason(self):
        if (self.action == "report") != (self.reason is not None):
            raise ValueError("Only reports require a reason.")
        return self


class ReportDeliveryError(Exception):
    def __init__(self, *, uncertain: bool):
        self.uncertain = uncertain
        super().__init__(
            "Report delivery is unconfirmed. Please wait before retrying."
            if uncertain
            else "Could not send the report. Please try again later."
        )


def report_message(
    surface: Literal["circle", "direct"],
    owner: str,
    sender: str,
    thread: str,
    payload: MessageSafetyAction,
) -> dict[str, bool]:
    """Use the configured support inbox. Never hold a database lock across provider I/O."""
    if payload.action != "report" or not payload.reason or not sender or owner == sender:
        raise ValueError("Invalid safety report")
    try:
        receipt = get_support_email_service().send_message(
            kind="support_request",
            subject="Message safety report",
            message=(
                f"Surface: {surface}\nThread ID: {thread}\nMessage ID: {payload.message_id}\n"
                f"Reported account ID: {sender}\nReason: {payload.reason}"
            ),
            user_id=owner,
            user_email=None,
            user_display_name=None,
            persona=None,
            page_url=None,
            user_agent=None,
        )
    except SupportEmailDeliveryUncertainError:
        raise ReportDeliveryError(uncertain=True) from None
    except (SupportEmailNotConfiguredError, SupportEmailSendError):
        raise ReportDeliveryError(uncertain=False) from None
    if receipt.get("accepted") is not True or not receipt.get("message_id"):
        raise ReportDeliveryError(uncertain=True)
    return {"reported": True}
