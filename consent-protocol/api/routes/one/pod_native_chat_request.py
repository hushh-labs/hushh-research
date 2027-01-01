"""The native Cloud Chat request carries one new input and no client tool schemas."""

from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, StrictBool, model_validator

from hushh_mcp.one_adk.multimodal_attachments import (
    CHAT_MESSAGE_MAX_CHARS,
    NativeChatAttachmentRef,
    validate_turn_attachments,
)

ForwardedKey = Literal[
    "timezone",
    "pkmContext",
    "pkmMemoryEnd",
    "pkmPageSensitivity",
    "runtimeCredential",
    "runtimeCredentialTransport",
    "runtimeProvider",
    "puppyDeviceId",
    "vertexProject",
    "vertexLocation",
    "dataDoorGrants",
    "screenContext",
    "specialistFocus",
    "communicationPreferences",
    "turnLocation",
    "mcpConfigurations",
    "mcpApproval",
    "mainChat",
    "locationChatReview",
    "locationChatConversation",
    "locationChatTimedApproval",
    "locationChatContinuation",
    "chatAttachments",
    "connectorContinuation",
    "nwsReport",
    "plaidPosture",
    "wikiHotDigest",
    "personSelectionHandle",
    "emailDraftContract",
    "pendingEmailDraft",
    "mailChoices",
    "calendarReviewContract",
    "emailReadReceiptContract",
    "portfolioSwitchContract",
    "consentContinuation",
    "financeShare",
    "feedAttention",
    "singleMemory",
]
RunIdentity = Annotated[str, Field(min_length=1, max_length=128)]


class NativeMcpDecisionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    interrupt_id: str = Field(alias="interruptId", min_length=1, max_length=256)
    confirmed: StrictBool


class NativePodChatRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    transport: Literal["native-adk-v1"]
    visual_mode: Literal["finance-dev"] | None = Field(default=None, alias="visualMode")
    portfolio_context: StrictBool = Field(default=False, alias="portfolioContext")
    plaid_context: StrictBool = Field(default=False, alias="plaidContext")
    account_context: StrictBool = Field(default=False, alias="accountContext")
    receipt_context: StrictBool = Field(default=False, alias="receiptContext")
    thread_id: RunIdentity = Field(alias="threadId")
    run_id: RunIdentity = Field(alias="runId")
    message: str | None = Field(default=None, min_length=1, max_length=CHAT_MESSAGE_MAX_CHARS)
    attachments: list[NativeChatAttachmentRef] = Field(default_factory=list, max_length=10)
    decision: NativeMcpDecisionRequest | None = None
    forwarded_props: dict[ForwardedKey, Any] = Field(alias="forwardedProps", default_factory=dict)

    @model_validator(mode="after")
    def require_one_input(self):
        has_text = self.message is not None and bool(self.message.strip())
        has_attachments = bool(self.attachments)
        if self.attachments:
            validate_turn_attachments(self.attachments)
        has_user_turn = has_text or has_attachments
        if has_user_turn == (self.decision is not None) or (
            self.message is not None and not has_text and not has_attachments
        ):
            raise ValueError("Provide a message, attachments, or a connector decision.")
        confirmed = bool(self.decision and self.decision.confirmed)
        if confirmed != ("mcpApproval" in self.forwarded_props):
            raise ValueError("An approval is required only for a confirmed connector decision.")
        if self.portfolio_context and self.decision is not None:
            raise ValueError("Portfolio reads require a fresh Finance turn.")
        if self.plaid_context and self.decision is not None:
            raise ValueError("Plaid reads require a fresh Finance turn.")
        if self.account_context and (self.decision is not None or self.visual_mode is not None):
            raise ValueError("Account reads require a fresh private chat turn.")
        if self.receipt_context and self.decision is not None:
            raise ValueError("Receipt reads require a fresh turn.")
        return self
