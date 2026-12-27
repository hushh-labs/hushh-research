"""Synchronous FastAPI background task. Only the request ID enters the task or push body."""

from collections.abc import Callable
from threading import Lock
from uuid import UUID

from .audit import public_request_payload
from .contracts import Lease, State, _valid_id, delegation_enabled
from .repository import DelegationRepository

PushSender = Callable[[UUID, dict[str, str]], None]


class RequestNotifications:
    """Share one instance per repository. Transports must deduplicate by request ID.

    A process can stop after sending but before recording delivery. In-flight
    suppression covers concurrent tasks in this instance, not that retry window.
    """

    def __init__(self, repository: DelegationRepository, send: PushSender) -> None:
        self._repository = repository
        self._send = send
        self._lock = Lock()
        self._in_flight: set[UUID] = set()

    def deliver(self, request_id: UUID) -> None:
        if not _valid_id(request_id) or not delegation_enabled():
            return
        with self._lock:
            if request_id in self._in_flight:
                return
            self._in_flight.add(request_id)
        try:
            request, _ = self._repository.get(request_id)
            if (
                type(request) is not Lease
                or request.request_id != request_id
                or request.state is not State.REQUESTED
                or self._repository.pending(request_id) is not True
                or not delegation_enabled()
            ):
                return
            self._send(request.scope.owner_id, public_request_payload(request_id))
            self._repository.delivered(request_id)
        except Exception:
            # Exceptions can contain provider credentials. Never propagate or
            # log their text. Unacknowledged work remains eligible for retry.
            return
        finally:
            with self._lock:
                self._in_flight.remove(request_id)
