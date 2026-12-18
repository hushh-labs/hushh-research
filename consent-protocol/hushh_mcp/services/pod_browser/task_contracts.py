"""Owner task contracts. Authority and execution facts are never request fields."""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Literal, Protocol

from pydantic import Field, field_validator, model_validator

from .consent import BrowserConsentPort, Purpose
from .contracts import (
    BrowserAuthorityPort,
    BrowserBinding,
    BrowserExecutionPort,
    BrowserReadiness,
    BrowserTabInfo,
    BrowserViewport,
    StrictContract,
)
from .control import BrowserControl
from .downloads import BrowserDownloadOffer
from .information import BrowserModelProcessing, InformationField
from .login_capture import BrowserLoginCaptureOffer
from .origin import public_origin
from .pause_classifier import PauseReason
from .review_contracts import BrowserHubReview

Phase = Literal[
    "running", "needs_owner", "completed", "unavailable", "outcome_uncertain", "cancelled"
]


class BrowserTaskRequest(StrictContract):
    request_id: str = Field(pattern=r"^[a-zA-Z0-9_-]{8,128}$")
    goal: str = Field(min_length=1, max_length=4096, repr=False)
    allowed_origins: tuple[str, ...] = Field(default=(), max_length=20, repr=False)
    fields: tuple[InformationField, ...] = Field(default=(), max_length=16)
    start_paused: bool = False
    spawn_new: bool = False
    linked_request_id: str | None = Field(default=None, pattern=r"^[a-zA-Z0-9_-]{8,128}$")
    conversation_id: str | None = Field(default=None, pattern=r"^[a-zA-Z0-9_.:-]{1,256}$")

    @model_validator(mode="after")
    def exact_selection(self):
        if len(set(self.allowed_origins)) != len(self.allowed_origins) or any(
            public_origin(origin) != origin for origin in self.allowed_origins
        ):
            raise ValueError("explicit public origins required")
        if len(set(self.fields)) != len(self.fields):
            raise ValueError("duplicate selected fields")
        return self


class BrowserCapability(StrictContract):
    available: bool
    code: str = Field(max_length=128)
    public_research_only: bool = False
    remembered_sessions_available: bool = False
    saved_logins_available: bool = False
    owner_id: str | None = Field(default=None, max_length=256)
    pod_id: str | None = Field(default=None, max_length=256)
    incarnation: str | None = Field(default=None, max_length=256)
    environment: Literal["development", "uat"] | None = None


class BrowserReviewOffer(StrictContract):
    review_id: str = Field(min_length=1, max_length=128)
    purpose: Purpose
    # Private terms are available only to the authenticated owner's review UI.
    # This object, like a screenshot, is never persisted in a task checkpoint.
    terms: dict = Field(repr=False)
    coordination: BrowserHubReview | None = None


class BrowserTaskSnapshot(StrictContract):
    binding: BrowserBinding
    phase: Phase
    control_owner: Literal["agent", "owner", "stopped", "uncertain"]
    control_epoch: int = Field(ge=1)
    next_sequence: int = Field(ge=1)
    revision: int = Field(ge=1)
    capability: BrowserCapability
    code: str | None = Field(default=None, max_length=128)
    summary: str | None = Field(default=None, max_length=2000, repr=False)
    review: BrowserReviewOffer | None = Field(default=None, repr=False)
    approved_origins: tuple[str, ...] = Field(default=(), max_length=20, repr=False)
    viewport: BrowserViewport | None = None
    tabs: tuple[BrowserTabInfo, ...] = Field(default=(), max_length=6, repr=False)
    input_pending: bool = False
    downloads: tuple[BrowserDownloadOffer, ...] = Field(default=(), max_length=10, repr=False)
    goal_completed: bool = False
    activity_receipt: dict | None = None
    credential_entry_active: bool = False
    credential_request: dict | None = Field(default=None, repr=False)
    login_capture: BrowserLoginCaptureOffer | None = Field(default=None, repr=False)
    pause_reason: PauseReason | None = None
    linked_request_id: str | None = Field(default=None, max_length=128)
    conversation_id: str | None = Field(default=None, max_length=256)

    @field_validator("activity_receipt")
    @classmethod
    def closed_activity_receipt(cls, value):
        from .activity_receipt import parse_activity_receipt

        if value is not None and parse_activity_receipt(value) is None:
            raise ValueError("Invalid Browser activity receipt")
        return value


class BrowserTaskReceipt(StrictContract):
    """Invocation metadata safe for One; private task output needs its own export."""

    binding: BrowserBinding
    phase: Phase
    revision: int = Field(ge=1)
    code: str | None = Field(default=None, max_length=128)
    review_id: str | None = Field(default=None, max_length=128)
    review_purpose: Purpose | None = None
    conversation_id: str | None = Field(default=None, max_length=256)
    # Finished in a conversation, result not yet given to One: the app sends a
    # hidden browser continuation so the result reaches the chat unasked.
    findings_pending: bool = False


@dataclass(frozen=True)
class BrowserOwnerAccess:
    owner_id: str
    pod_id: str
    incarnation: str
    expires_at: int
    # Rechecks the exact session/subject, incarnation lease, and update fence.
    check: Callable[[], Awaitable[None]] = field(repr=False)
    environment: Literal["development", "uat"] = "development"
    conversation_id: str | None = None


class BrowserReviewAuthorityPort(BrowserConsentPort, Protocol):
    """Narrow existing action-ledger coordination. No pod SQL credentials.

    ``offer`` forwards an opaque private commitment and bound metadata to the
    existing authority; ``confirm`` is reachable only from authenticated owner
    control. Neither method accepts a caller assertion of approval/readiness.
    """

    async def offer_review(
        self, binding: BrowserBinding, purpose: Purpose, private_terms: dict
    ) -> BrowserReviewOffer: ...

    async def confirm_review(
        self, binding: BrowserBinding, review_id: str, receipt: str
    ) -> None: ...

    async def refresh_review(
        self, binding: BrowserBinding, review_id: str
    ) -> BrowserReviewOffer: ...

    async def release(self, binding: BrowserBinding) -> None: ...


class BrowserLauncherPort(Protocol):
    """Trusted qualified native launcher and bridge, not a request-side adapter."""

    readiness: BrowserReadiness

    async def launch(
        self,
        binding: BrowserBinding,
        *,
        allowed_origins: tuple[str, ...],
        consent: BrowserConsentPort,
        authority: BrowserAuthorityPort,
    ) -> BrowserExecutionPort: ...


class BrowserModelPort(Protocol):
    model_name: str
    transport: str

    async def run(
        self, *, control: BrowserControl, processing: BrowserModelProcessing, goal: str
    ) -> object:
        """Returns BrowserTaskResultV1 after ephemeral model/session teardown.

        Cancellation must acknowledge that teardown before raising. Unconfirmed
        cleanup raises BROWSER_MODEL_STOP_UNCONFIRMED; the update permit stays held.
        """
        ...


class BrowserTaskLogPort(Protocol):
    """The existing sealed PodCommitLog; never a parallel state store."""

    async def require_open(self) -> None: ...
    async def append(
        self, kind: str, payload: dict, *, expected_seq: int | None = None
    ) -> object: ...
    async def replay(self) -> list[dict]: ...
