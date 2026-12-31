"""The pod's front door once its ingress is public: an in-process path policy.

Cloud Run IAM is service-wide. The moment a pod accepts a browser and a device
directly (``PodSpec.ingress = direct``: public ingress, ``allUsers`` invoker), the
``run.invoker`` lock that used to keep ``/pod/info``, ``/pod/public-key``, the
maintenance tick, the migration routes and the A2A door hub-only stops applying.
A sidecar cannot restore that per path, because the three admission seams all
assert one container. One middleware can, and this is it.

Two surfaces:

* **App surface.** Health, the session routes, status, config, the turn, the
  conversation close, the owner's memory doors, the owner's sealed AI selection, the
  Puppy relay. These carry their own authentication (a pod session bearer, or nothing
  for health) and are reachable by anyone who can reach the pod.
* **Machine wall.** Everything else requires the Google ID token the hub already
  sends with every call it makes to a pod, verified with the same
  ``verify_scheduler_request`` the tick and the migration routes use, against the
  audiences this pod may be called by (its own URL, with or without a trailing
  slash, its bare host, and the configured tick audience) and the caller emails
  already rendered into every pod. A request that fails answers 404, never 401 or
  403: the wall is not an oracle for which routes exist. A websocket that fails is
  closed 1008 before it is accepted.

The wall is always on inside a pod. It needs no configuration because it reuses
what every pod already has, and it must not be a switch: a pod whose ingress is
widened before its wall is up would serve its key and its migration door to the
public for as long as the switch stayed off.
"""

from __future__ import annotations

import logging
import os
import re
from typing import Any, Callable, Optional

from hushh_mcp.services.pod_wall import POD_WALL_NOT_FOUND_BODY
from hushh_mcp.services.scheduler_identity import (
    SchedulerIdentity,
    SchedulerIdentityError,
    verify_scheduler_request,
)

logger = logging.getLogger(__name__)

#: Exact paths and prefixes that carry their own authentication (or none, for
#: health) and are therefore reachable without a hub identity.
APP_SURFACE_EXACT: frozenset[str] = frozenset(
    {
        # Liveness only, and Cloud Run's own startup probe hits `/health`
        # (gcp_backend.py:334), so these two cannot move behind the wall.
        # Neither body carries anything about the person.
        "/health",
        "/health/ready",
        # `/health/capabilities` is DELIBERATELY NOT HERE.
        #
        # Its docstring says the body is safe to serve to a browser, and that is
        # true of the OWNER's browser. Once a pod takes the direct ingress axis
        # the same surface faces the internet, and "which features this person's
        # agent can currently deliver" is a fingerprint of one named individual
        # even with no provider name or error text in it. The two claims are not
        # the same claim, and the second one has to be made deliberately.
        #
        # Nothing in production reads it: the only references outside this file
        # are its own tests. Founder decision 2026-09-11, on being asked whether
        # the health surface should be world-readable: "some, not all".
        # Worker verifies a dedicated queue identity; it gains no machine-route access.
        "/api/one/pod/commands/transcriptions",
        "/api/one/pod/commands/assess",
        "/api/one/pod/live/readiness",
        "/api/one/pod/live/session",
        "/api/one/pod/live/ws",
        "/api/one/pod/memory/proposals",
        "/api/one/pod/memory/rewrite",
        "/api/one/pod/answers/compose",
        "/api/one/pod/information-exchange/prepare",
        "/api/one/pod/files/worker",
        "/api/one/pod/tasks",
        "/api/one/pod/tasks/control",
        "/api/one/pod/tasks/review",
        "/api/one/pod/tasks/continue",
        "/api/one/pod/tasks/worker",
        "/api/one/pod/feed/for-you/wake",
        "/api/one/pod/files/jobs",
        "/api/one/pod/files/repair-index",
        "/api/one/pod/files/usage",
        "/api/one/pod/files/settings",
        "/api/one/pod/files/list",
        "/api/one/pod/files/entry",
        "/api/one/pod/files/create",
        "/api/one/pod/files/chunk",
        "/api/one/pod/files/complete",
        "/api/one/pod/files/mutate",
        "/api/one/pod/files/recent",
        "/api/one/pod/files/search",
        "/api/one/pod/files/replace",
        "/api/one/pod/files/purge",
        "/api/one/pod/files/chat-staging/create",
        "/api/one/pod/files/chat-staging/chunk",
        "/api/one/pod/files/chat-staging/complete",
        "/api/one/pod/files/chat-staging/content",
        "/api/one/pod/files/chat-staging/promote",
        "/api/one/pod/files/chat-staging/unpromote",
        "/api/one/pod/files/wiki/overview",
        "/api/one/pod/files/wiki/page",
        "/api/one/pod/files/wiki/opt-in",
        "/api/one/pod/files/wiki/confirm",
        "/api/one/pod/files/wiki/projection/derive",
        "/api/one/pod/files/wiki/forget",
        "/api/one/pod/files/wiki/migrate",
        "/api/one/pod/files/wiki/rollback",
        "/api/one/pod/files/wiki/import",
        "/api/one/pod/files/wiki/optimize",
        "/api/one/pod/files/workspaces/status",
        "/api/one/pod/files/workspaces/execute",
        "/api/one/pod/files/workspaces/control",
        "/api/one/pod/files/workspaces/forget",
        "/api/one/pod/status",
        "/api/one/pod/config",
        "/api/one/pod/turn",
        "/api/one/pod/turn/stream",
        "/api/one/pod/turn/cancel",
        "/api/one/pod/puppy/conversations",
        "/api/one/pod/puppy/models",
        "/api/one/pod/puppy/probe",
        "/api/one/pod/plaid/vault/link-token",
        "/api/one/pod/plaid/vault/exchange",
        "/api/one/pod/plaid/vault/snapshot",
        "/api/one/pod/plaid/vault/remove",
        "/api/one/pod/chat-tasks",
        "/api/one/pod/first-tool-replay",
        "/api/one/pod/agent-chat",
        "/api/one/pod/agent-chat/capabilities",
        "/api/one/pod/agent-chat/events",
        "/api/one/pod/agent-chat/search",
        "/api/one/pod/agent-chat/browser-activity",
        "/api/one/pod/agent-chat/portfolio-context",
        "/api/one/pod/agent-chat/plaid-context",
        "/api/one/pod/agent-chat/receipt-context",
        "/api/one/pod/agent-chat/migration/import",
        # The owner's ratings, and voice command proposals validated and
        # checkpointed in the agent (pod_command_proposals.py). Same owner app
        # session as chat; ids, enums and the owner's own plan only.
        "/api/one/pod/agent-chat/approvals",
        "/api/one/pod/agent-chat/feedback",
        "/api/one/pod/agent-chat/proposals",
        "/api/one/pod/agent-chat/proposals/typed",
        # The route verifies its own dedicated Pub/Sub OIDC identity; it does
        # not admit that principal to any other machine or owner route.
        "/api/one/pod/gmail/push",
        "/api/one/pod/actions/gmail/proposals",
        "/api/one/pod/actions/gmail/mailbox",
        "/api/one/pod/actions/gmail/draft",
        "/api/one/pod/actions/gmail/attachments",
        "/api/one/pod/actions/gmail/attachments/discard",
        "/api/one/pod/actions/calendar/proposals",
        "/api/one/pod/actions/calendar/invitation-response",
        "/api/one/pod/actions/calendar/invitation-batch",
        "/api/one/pod/actions/calendar/meeting-response",
        "/api/one/pod/actions/calendar/invitation-offer",
        "/api/one/pod/actions/calendar/holds",
        "/api/one/pod/actions/calendar/holds/release",
        "/api/one/pod/calendar/events",
        "/api/one/pod/read-only/calendar/events",
        "/api/one/pod/read-only/calendar/schedule/today",
        "/api/one/pod/read-only/calendar/schedule/availability",
        "/api/one/pod/read-only/gmail/followups/account",
        "/api/one/pod/read-only/gmail/followups/inbox",
        "/api/one/pod/calendar/booking/owner-grant",
        "/api/one/pod/calendar/booking/owner-review",
        "/api/one/pod/calendar/schedule/today",
        "/api/one/pod/calendar/schedule/availability",
        "/api/one/pod/calendar/schedule/event",
        "/api/one/pod/calendar/schedule/brief",
        "/api/one/pod/calendar/invitations",
        "/api/one/pod/calendar/invitations/decision",
        "/api/one/pod/calendar/invitations/day-view",
        "/api/one/pod/calendar/invitations/draft",
        "/api/one/pod/calendar/insights",
        "/api/one/pod/calendar/meetings/library",
        "/api/one/pod/calendar/meetings/files",
        "/api/one/pod/calendar/meetings/file-link",
        "/api/one/pod/calendar/meetings/workspace",
        "/api/one/pod/calendar/sync",
        "/api/one/pod/gmail/draft",
        "/api/one/pod/gmail/reveal-ephemeral",
        "/api/one/pod/gmail/todos",
        "/api/one/pod/gmail/followups/account",
        "/api/one/pod/gmail/followups/recent",
        "/api/one/pod/gmail/followups/people",
        "/api/one/pod/gmail/followups/inbox",
        "/api/one/pod/gmail/followups/overview-search",
        "/api/one/pod/gmail/followups/thread",
        "/api/one/pod/gmail/followups/brief",
        "/api/one/pod/gmail/followups/search",
        "/api/one/pod/gmail/followups/open",
        "/api/one/pod/gmail/followups/track",
        "/api/one/pod/gmail/followups/check",
        "/api/one/pod/gmail/followups/draft",
        "/api/one/pod/gmail/followups/document",
        "/api/one/pod/gmail/followups/reconcile",
        "/api/one/pod/gmail/followups/images",
        "/api/one/pod/todos/suggestions",
        "/api/one/pod/todos/suggestions/status",
        "/api/one/pod/browser/capability",
        "/api/one/pod/browser/tasks",
        "/api/one/pod/browser/worker",
        "/api/one/pod/browser/sessions/forget",
        "/api/one/puppy/relay",
        # The owner's memory doors (api/routes/one/pod_memory.py). Each is named
        # here one at a time rather than by a `/memory/` prefix, so a later memory
        # route does not inherit public reach by being filed in the same folder.
        #
        # `status` is the owner reading their own counts, sequence numbers and
        # provider words. No content leaves on it, and a person who cannot see what
        # their agent remembers without the hub does not hold the memory.
        #
        # `revoke` is destructive, and that is the argument FOR it: erasure that
        # works only while a third party is reachable is a request, not erasure.
        # It is owner-scoped twice over (the binding names this pod's owner, the ids
        # are this pod's own) and the route requires the binding's `pod.revoke`
        # scope, matching `/api/one/pod/session/revoke` beside it.
        #
        # The cost, taken knowingly and identical to the one `/api/one/pod/turn`
        # already carries: the hub relay reaches these same three paths with its
        # Google identity, and the wall no longer re-checks it there. The route's
        # own admission (a hub-verified consent token, or this pod's app-role
        # session) becomes the whole defence, which is what "app surface" means.
        #
        # `provider-consent` carries both directions of one answer. Withdrawal is
        # the direction that must survive an outage, so it cannot live behind a wall
        # that needs the hub to open. Granting is unchanged by being here: it still
        # demands the hub-minted `cap.memory.provider.process` token and answers 503
        # when the hub cannot be asked, so this path is never more powerful than the
        # hub-relayed one.
        "/api/one/pod/memory/status",
        "/api/one/pod/memory/revoke",
        "/api/one/pod/memory/provider-consent",
        # The owner's sealed "Bring your own AI" (api/routes/one/pod_ai_selection.py):
        # PUT, GET, DELETE and body-free verified-default PATCH on one path. The point of sealing the key to the pod is
        # that the hub never holds it, so the owner's app must reach this door directly.
        # Same trade as the memory doors: the route's own admission is the whole
        # defence (a hub-verified owner consent, or an app-role session with
        # `pod.config` to change it and `pod.status` to read it), and the envelope is
        # opened only after that admission, by a key that never leaves this process.
        "/api/one/pod/ai-selection",
        "/api/one/pod/ai-selection/activate",
        "/api/one/pod/ai-selection/deactivate",
        "/api/one/pod/circle-rules",
        "/api/one/pod/circle-rules/preview",
        "/api/one/pod/goals-plan",
        # The app leaves a sealed copy of memory.md for scheduled tasks; write-only.
        "/api/one/pod/memory/document",
        # Read-only capability check before atomic sensitivity-aware memory sync.
        "/api/one/pod/memory/document/capabilities",
        # For you cards made in the sandbox from the Feed page; owner-local only.
        "/api/one/pod/feed/for-you",
        "/api/one/pod/feed/for-you/refresh",
    }
)
APP_SURFACE_PREFIXES: tuple[str, ...] = (
    "/api/one/pod/session/",
    "/api/one/pod/conversation/",
)

_NOT_FOUND = POD_WALL_NOT_FOUND_BODY

_CONVERSATION = r"[A-Za-z0-9_-]{1,256}"
_UUID = r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
#: Parameterised app routes, one exact pattern each. A new route under the same
#: folder stays walled until it is named here.
APP_SURFACE_PATTERNS: tuple[re.Pattern[str], ...] = tuple(
    re.compile(pattern)
    for pattern in (
        r"/api/one/pod/puppy/conversations/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}",
        rf"/api/one/pod/agent-chat/(?:history|conversations)/{_CONVERSATION}",
        rf"/api/one/pod/agent-chat/conversations/{_CONVERSATION}/clear",
        rf"/api/one/pod/agent-chat/conversations/{_CONVERSATION}/messages/[A-Za-z0-9_.:-]{{1,256}}",
        rf"/api/one/pod/agent-chat/conversations/{_CONVERSATION}/review-address",
        rf"/api/one/pod/agent-chat/conversations/{_CONVERSATION}/answered-cards/[A-Za-z0-9_.:-]{{1,256}}",
        rf"/api/one/pod/agent-chat/history/{_CONVERSATION}/information-requests",
        rf"/api/one/pod/agent-chat/information-requests/{_UUID}/conversation",
        r"/api/one/pod/agent-chat/connectors/[A-Za-z0-9_-]{1,128}/mcp/review",
        # Settings' tool refresh and connector login (pod_agent_chat_connectors.py):
        # only owner-registered custom connectors, exactly as the hub routes admit.
        r"/api/one/pod/agent-chat/connectors/custom_[0-9a-f]{32}"
        r"/mcp/(?:catalog|verify|oauth/(?:begin|complete|cancel))",
        # Messages sent while a turn runs, live mirror attach, and stop (pod_agent_chat.py).
        rf"/api/one/pod/agent-chat/runs/{_CONVERSATION}/(?:queue|stop|stream)",
        rf"/api/one/pod/agent-chat/runs/{_CONVERSATION}/queue/[A-Za-z0-9_-]{{8,64}}",
        rf"/api/one/pod/agent-chat/proposals/{_UUID}(?:/(?:settle|dispatch))?",
        r"/api/one/pod/connectors/(?:gmail|calendar|drive|contacts)",
        r"/api/one/pod/connectors/(?:gmail|calendar|drive|contacts)/accounts(?:/[a-f0-9]{32})?",
        r"/api/one/pod/connectors/gmail/accounts/[a-f0-9]{32}/receipts/(?:scan|month|detail|notice|notice-source|resolve|sync-hint)",
        r"/api/one/pod/connectors/gmail/accounts/[a-f0-9]{32}/state/(?:tracking|topics|receipt_prefs|receipt_answers)/(?:read|write)",
        r"/api/one/pod/circle-rules/rule_[a-z0-9][a-z0-9_-]{7,63}(?:/toggle)?",
        r"/api/one/pod/actions/(?:gcal|gmod|gdrv)_[A-Za-z0-9_-]{16,64}/confirm",
        r"/api/one/pod/actions/gcal_[A-Za-z0-9_-]{16,64}/cancel",
        r"/api/one/pod/actions/(?:gmod|gcal)_[A-Za-z0-9_-]{16,64}/status",
        r"/api/one/pod/browser/tasks/browser_[a-f0-9]{32}(?:/(?:frame|stream|tabs|events|control|release-control|input|review|session(?:/export)?))?",
        r"/api/one/pod/browser/tasks/browser_[a-f0-9]{32}/downloads/[a-f0-9]{32}",
        r"/api/one/pod/browser/tasks/browser_[a-f0-9]{32}/credentials(?:/(?:use|transient))?",
        r"/api/one/pod/browser/tasks/browser_[a-f0-9]{32}/captured-login/(?:claim|dismiss)",
    )
)


def is_app_surface(path: str) -> bool:
    """Whether ``path`` is on the app surface. A trailing slash never widens it."""
    clean = str(path or "")
    if clean != "/" and clean.endswith("/"):
        clean = clean.rstrip("/")
    if clean in APP_SURFACE_EXACT:
        return True
    if any(pattern.fullmatch(clean) for pattern in APP_SURFACE_PATTERNS):
        return True
    if clean.startswith(APP_SURFACE_PREFIXES):
        # The conversation prefix admits only the close verb; anything else under
        # it is a machine route until a lane names it here.
        if clean.startswith("/api/one/pod/conversation/"):
            return clean.endswith("/close")
        return True
    return False


def hub_caller_allowlist() -> tuple[str, ...]:
    """The union of the two allowlists every pod is already rendered with."""
    names: set[str] = set()
    for env in ("HUSSH_POD_HUB_CALLER_EMAILS", "HUSSH_POD_TICK_ALLOWED_EMAILS"):
        for part in str(os.getenv(env) or "").split(","):
            if part.strip():
                names.add(part.strip().lower())
    return tuple(sorted(names))


def _header(headers: Any, name: str) -> str:
    wanted = name.lower().encode("latin-1")
    for key, value in headers or ():
        if key.lower() == wanted:
            return str(value.decode("latin-1")).strip()
    return ""


def accepted_audiences(scope: dict[str, Any]) -> tuple[str, ...]:
    """Every spelling of this pod's own address a hub-minted token may carry."""
    headers = scope.get("headers") or ()
    host = _header(headers, "host")
    proto = _header(headers, "x-forwarded-proto") or str(scope.get("scheme") or "https")
    candidates: list[str] = []
    if host:
        candidates.extend((f"{proto}://{host}", f"{proto}://{host}/", host))
        if proto != "https":
            candidates.extend((f"https://{host}", f"https://{host}/"))
    tick = str(os.getenv("HUSSH_POD_TICK_AUDIENCE") or "").strip()
    if tick:
        candidates.append(tick)
    return tuple(dict.fromkeys(c for c in candidates if c))


#: Test seam. Resolved at call time, like ``scheduler_identity``'s own verifier, so
#: a test that substitutes it is really substituting it.
identity_verifier: Optional[Callable[[str, str], dict[str, Any]]] = None


def verify_hub_identity(scope: dict[str, Any]) -> SchedulerIdentity:
    """Raise ``SchedulerIdentityError`` unless the request carries a hub identity."""
    return verify_scheduler_request(
        authorization_header=_header(scope.get("headers") or (), "authorization"),
        audience=accepted_audiences(scope),
        allowed_emails=hub_caller_allowlist(),
        verifier=identity_verifier,
    )


class PodIngressPolicy:
    """Pure ASGI: the app surface passes, the machine wall verifies, the rest is 404."""

    def __init__(self, app: Any) -> None:
        self._app = app

    async def __call__(self, scope: dict[str, Any], receive: Any, send: Any) -> None:
        kind = scope.get("type")
        if kind not in {"http", "websocket"}:
            await self._app(scope, receive, send)
            return
        path = str(scope.get("path") or "")
        if is_app_surface(path):
            await self._app(scope, receive, send)
            return
        try:
            identity = verify_hub_identity(scope)
        except SchedulerIdentityError as exc:
            logger.info("pod_ingress.walled path=%s reason=%s", path, exc.reason)
            await self._refuse(scope, send)
            return
        scope.setdefault("state", {})["hub_identity"] = identity
        await self._app(scope, receive, send)

    @staticmethod
    async def _refuse(scope: dict[str, Any], send: Any) -> None:
        if scope.get("type") == "websocket":
            await send({"type": "websocket.close", "code": 1008, "reason": "not found"})
            return
        await send(
            {
                "type": "http.response.start",
                "status": 404,
                "headers": [
                    (b"content-type", b"application/json"),
                    (b"content-length", str(len(_NOT_FOUND)).encode("ascii")),
                ],
            }
        )
        await send({"type": "http.response.body", "body": _NOT_FOUND})


__all__ = [
    "APP_SURFACE_EXACT",
    "APP_SURFACE_PATTERNS",
    "APP_SURFACE_PREFIXES",
    "PodIngressPolicy",
    "accepted_audiences",
    "hub_caller_allowlist",
    "identity_verifier",
    "is_app_surface",
    "verify_hub_identity",
]
