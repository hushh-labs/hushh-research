"""Memory-only state shared by the Browser control and lifecycle owners."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, field

from hushh_mcp.services.pod_upgrade_admission import TurnPermit

from .contracts import BrowserBinding
from .control import BrowserControl
from .information import BrowserModelProcessing
from .login_capture import BrowserLoginCaptureOffer, TransientCapturedLogin
from .sessions import BrowserSessions
from .task_authority import TaskAuthority, TaskConsent
from .task_contracts import (
    BrowserOwnerAccess,
    BrowserReviewOffer,
    BrowserTaskRequest,
    BrowserTaskSnapshot,
    Phase,
)


@dataclass
class BrowserTaskState:
    binding: BrowserBinding
    request: BrowserTaskRequest | None = field(repr=False)
    access: BrowserOwnerAccess | None = field(repr=False)
    permit: TurnPermit = field(repr=False)
    request_id: str
    request_commitment: str = field(repr=False)
    terminal: BrowserTaskSnapshot | None = field(default=None, repr=False)
    close_payload: dict | None = field(default=None, repr=False)
    consent: TaskConsent | None = field(default=None, repr=False)
    authority: TaskAuthority | None = field(default=None, repr=False)
    control: BrowserControl | None = field(default=None, repr=False)
    processing: BrowserModelProcessing | None = field(default=None, repr=False)
    sessions: BrowserSessions | None = field(default=None, repr=False)
    worker: asyncio.Task | None = field(default=None, repr=False)
    monitor: asyncio.Task | None = field(default=None, repr=False)
    closing: asyncio.Task | None = field(default=None, repr=False)
    starting: asyncio.Task | None = field(default=None, repr=False)
    input_worker: asyncio.Task | None = field(default=None, repr=False)
    save_worker: asyncio.Task | None = field(default=None, repr=False)
    credential_worker: asyncio.Task | None = field(default=None, repr=False)
    input_commitment: str | None = field(default=None, repr=False)
    delivery_id: str | None = None
    delivery_attached: asyncio.Event = field(default_factory=asyncio.Event, repr=False)
    publication_finished: asyncio.Event = field(default_factory=asyncio.Event, repr=False)
    finished: asyncio.Event = field(default_factory=asyncio.Event, repr=False)
    phase: Phase = "running"
    revision: int = 1
    last_checkpoint_revision: int = 0
    checkpoint_lock: asyncio.Lock = field(default_factory=asyncio.Lock, repr=False)
    code: str | None = None
    summary: str | None = field(default=None, repr=False)
    # Memory-only findings for One in the same owner, pod and conversation.
    # Never checkpointed: the sealed log keeps only the owner card summary.
    findings: str | None = field(default=None, repr=False)
    findings_private: bool = False
    findings_delivered: bool = False
    # The owner typed into this browser: a sign-in, a code or their own words.
    # Its pages may show private values from then on, for this whole browser.
    owner_typed: bool = False
    sources: tuple[str, ...] = field(default=(), repr=False)
    activity_receipt: dict | None = None
    review: BrowserReviewOffer | None = field(default=None, repr=False)
    closed: bool = False
    processing_approved: bool = False
    stop_refusal: str | None = None
    model_completed: bool = False
    interactive_session: bool = False
    resume_on_run: bool = False
    # Monotonic for this live context: clearing a login prompt or completing a
    # fill must not turn its authenticated cookies back into public browsing.
    private_context: bool = False
    saved_downloads: dict[str, dict] = field(default_factory=dict, repr=False)
    operation: asyncio.Lock = field(default_factory=asyncio.Lock, repr=False)
    review_operation: asyncio.Lock = field(default_factory=asyncio.Lock, repr=False)
    review_ready: asyncio.Event = field(default_factory=asyncio.Event, repr=False)
    review_waiting: str | None = None
    captured_login: TransientCapturedLogin | None = field(default=None, repr=False)
    observers: set[asyncio.Event] = field(default_factory=set, repr=False)

    def set_captured_login(self, captured: TransientCapturedLogin | None) -> None:
        if captured is None:
            return
        if self.captured_login is not None and self.captured_login is not captured:
            self.captured_login.wipe()
        self.captured_login = captured

    def pop_captured_login(self) -> TransientCapturedLogin | None:
        current = self.captured_login
        self.captured_login = None
        return current

    def clear_captured_login(self) -> None:
        if self.captured_login is not None:
            self.captured_login.wipe()
            self.captured_login = None

    def login_capture_offer(self) -> BrowserLoginCaptureOffer | None:
        if self.captured_login is None:
            return None
        offer = self.captured_login.offer()
        if offer is None:
            self.captured_login = None
        return offer

    def notify_observers(self) -> None:
        for observer in tuple(self.observers):
            observer.set()

    def detach_terminal(self, snapshot: BrowserTaskSnapshot) -> None:
        """Joined browser is gone; retain no bearer closure, goal or private port."""
        if snapshot.phase != "completed":
            self.clear_captured_login()
            self.findings = None
        if self.control is not None:
            self.sources = tuple(getattr(self.control, "visited_pages", ()))
        self.terminal, self.revision, self.summary = snapshot, snapshot.revision, snapshot.summary
        self.request = self.access = self.processing = self.consent = None
        self.sessions = self.authority = self.control = None
        self.worker = self.monitor = self.input_worker = self.starting = self.save_worker = None
        self.credential_worker = None
        self.input_commitment = None
        self.notify_observers()
