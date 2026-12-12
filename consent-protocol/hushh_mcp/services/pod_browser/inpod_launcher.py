"""Pod-side composition of the fixed launcher and authoritative network broker."""

from __future__ import annotations

import asyncio
import json
import os
import socket
import subprocess
import sys
import time
from collections.abc import Callable
from typing import TYPE_CHECKING, Any
from uuid import uuid4

from .connected_executor import ConnectedBrowserExecutor
from .contracts import BrowserAuthorityPort, BrowserBinding, BrowserReadiness, BrowserRefused
from .launch_protocol import (
    AGENT_ID,
    CONTROL_FD,
    LaunchRefused,
    connected_socket,
    receive,
    send,
)
from .network import BrowserNetworkAuthorityPort, BrowserNetworkBroker

if TYPE_CHECKING:
    from .consent import BrowserConsentPort

NetworkAuthorityFactory = Callable[
    [BrowserBinding, "BrowserConsentPort", BrowserAuthorityPort], BrowserNetworkAuthorityPort
]


def discard_bootstrap_channel() -> None:
    """Fence an unused generation when startup qualification/recovery refuses."""
    if (
        sys.platform != "linux"
        or os.getresuid() != (AGENT_ID,) * 3
        or os.environ.pop("HUSSH_BROWSER_LAUNCH_FD", None) != str(CONTROL_FD)
    ):
        return
    try:
        with socket.socket(fileno=CONTROL_FD) as connection:
            connected_socket(connection, socket.SOCK_SEQPACKET)
            connection.shutdown(socket.SHUT_RDWR)
    except (OSError, LaunchRefused):
        pass


async def _readable(connection: socket.socket) -> None:
    loop = asyncio.get_running_loop()
    ready = loop.create_future()

    def wake() -> None:
        if not ready.done():
            ready.set_result(None)

    descriptor = connection.fileno()
    loop.add_reader(descriptor, wake)
    try:
        await ready
    finally:
        loop.remove_reader(descriptor)


async def _exact(connection: socket.socket, size: int) -> bytes:
    result = b""
    while len(result) < size:
        value = await asyncio.get_running_loop().sock_recv(connection, size - len(result))
        if not value:
            raise BrowserRefused("BROWSER_LAUNCH_REFUSED")
        result += value
    return result


class InPodBrowserLauncher:
    """Only trusted startup can provide readiness and the network authority.

    The inherited descriptor never becomes a route field. A dead/ambiguous
    helper connection is permanently fenced; this adapter never restarts work.
    """

    def __init__(
        self,
        *,
        connection: socket.socket,
        readiness: BrowserReadiness,
        network_authority: NetworkAuthorityFactory,
        open_public_web: bool = False,
    ) -> None:
        connected_socket(connection, socket.SOCK_SEQPACKET)
        connection.setblocking(False)
        self.readiness = readiness
        self._connection, self._network_authority = connection, network_authority
        self._open_public_web = bool(open_public_web)
        self._lock = asyncio.Lock()
        self._active: str | None = None
        self._closed = False
        self._supervisor: subprocess.Popen | None = None

    @classmethod
    def from_container(
        cls,
        *,
        readiness: BrowserReadiness,
        network_authority: NetworkAuthorityFactory,
        open_public_web: bool = False,
    ) -> InPodBrowserLauncher:
        """Start one ordinary supervisor under One's UID, with no listener.

        The clean environment avoids accidental diagnostic disclosure; it is
        not a Browser-to-One security boundary in this deployment mode.
        """
        from .container_worker import ENTRYPOINT, ENVIRONMENT, PYTHON

        readiness.require_ready()
        if readiness.version != 2 or sys.platform != "linux" or os.geteuid() == 0:
            raise BrowserRefused("BROWSER_EXECUTION_NOT_READY")
        worker_mode = (
            "enabled"
            if readiness.chromium_sandbox
            else ("outer_isolated" if readiness.cloud == "ace" else "disabled")
        )
        parent, child = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        supervisor = None
        try:
            supervisor = subprocess.Popen(  # noqa: S603 - fixed image command and qualified mode
                [
                    PYTHON,
                    "-I",
                    ENTRYPOINT,
                    "--supervise",
                    str(child.fileno()),
                    worker_mode,
                ],
                env=ENVIRONMENT,
                cwd="/",
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                close_fds=True,
                pass_fds=(child.fileno(),),
                start_new_session=True,
            )
            instance = cls(
                connection=parent,
                readiness=readiness,
                network_authority=network_authority,
                open_public_web=open_public_web,
            )
            instance._supervisor = supervisor
            return instance
        except BaseException:
            parent.close()
            if supervisor is not None:
                try:
                    supervisor.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    # No launch request was sent, so no Browser worker exists.
                    supervisor.kill()
                    supervisor.wait(timeout=3)
            raise
        finally:
            child.close()

    @classmethod
    def from_bootstrap(
        cls,
        *,
        readiness: BrowserReadiness,
        network_authority: NetworkAuthorityFactory,
        open_public_web: bool = False,
    ) -> InPodBrowserLauncher:
        if (
            sys.platform != "linux"
            or os.getresuid() != (AGENT_ID,) * 3
            or os.environ.pop("HUSSH_BROWSER_LAUNCH_FD", None) != str(CONTROL_FD)
        ):
            raise BrowserRefused("BROWSER_LAUNCH_UNAVAILABLE")
        connection = None
        try:
            connection = socket.socket(fileno=CONTROL_FD)
            return cls(
                connection=connection,
                readiness=readiness,
                network_authority=network_authority,
                open_public_web=open_public_web,
            )
        except (OSError, LaunchRefused):
            if connection is not None:
                connection.close()
            raise BrowserRefused("BROWSER_LAUNCH_UNAVAILABLE") from None
        except BaseException:
            if connection is not None:
                connection.close()
            raise

    def _fence(self) -> None:
        self._closed = True
        try:
            self._connection.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        self._connection.close()

    async def _request(
        self, operation: str, identifier: str, child: socket.socket | None = None
    ) -> None:
        if self._closed:
            raise BrowserRefused("BROWSER_LAUNCH_UNAVAILABLE")
        try:
            async with asyncio.timeout(8):
                send(self._connection, operation, identifier, child)
                await _readable(self._connection)
                result, response_id, descriptor = receive(self._connection)
                if descriptor is not None:
                    descriptor.close()
                    raise BrowserRefused("BROWSER_LAUNCH_REFUSED")
                if response_id != identifier or result != (
                    "started" if operation == "launch" else "stopped"
                ):
                    raise BrowserRefused("BROWSER_LAUNCH_REFUSED")
        except BaseException:
            self._fence()
            raise

    async def _stop(self, identifier: str) -> None:
        async with self._lock:
            if self._active != identifier:
                return
            # No fake settlement after a lost helper. Its EOF handler/deadline
            # may clean up, but update admission needs a confirmed stop receipt.
            await self._request("stop", identifier)
            self._active = None

    async def launch(
        self,
        binding: BrowserBinding,
        *,
        allowed_origins: tuple[str, ...],
        consent: BrowserConsentPort,
        authority: BrowserAuthorityPort,
        open_public_web: bool | None = None,
    ) -> ConnectedBrowserExecutor:
        self.readiness.require_ready()
        await authority.check_binding(binding)
        if binding.expires_at <= time.time():
            raise BrowserRefused("BROWSER_BINDING_EXPIRED")
        identifier = uuid4().hex
        broker = BrowserNetworkBroker(
            binding=binding,
            allowed_origins=frozenset(allowed_origins),
            authority=self._network_authority(binding, consent, authority),
            open_public_web=(
                self._open_public_web if open_public_web is None else bool(open_public_web)
            ),
        )
        parent = child = None
        launched = False
        try:
            parent, child = socket.socketpair()
            async with self._lock:
                if self._active is not None:
                    raise BrowserRefused("BROWSER_BUSY")
                self._active = identifier
                launched = True
                await self._request("launch", identifier, child)
            child.close()
            return await self._connect_worker(parent, binding, authority, broker, identifier)
        except BaseException:
            if parent is not None:
                parent.close()
            try:
                try:
                    if launched:
                        await asyncio.shield(self._stop(identifier))
                finally:
                    await broker.close()
            except BaseException:
                # The runtime has no executor yet. An ordinary launch refusal
                # would wrongly look safe to release its update permit.
                raise BrowserRefused("BROWSER_LAUNCH_STOP_UNCONFIRMED") from None
            raise
        finally:
            if child is not None:
                child.close()

    async def _connect_worker(
        self,
        parent: socket.socket,
        binding: BrowserBinding,
        authority: BrowserAuthorityPort,
        broker: BrowserNetworkBroker,
        identifier: str,
    ) -> ConnectedBrowserExecutor:
        parent.setblocking(False)
        async with asyncio.timeout(15):
            raw = binding.model_dump_json().encode()
            await asyncio.get_running_loop().sock_sendall(parent, len(raw).to_bytes(4, "big") + raw)
            if self.readiness.version == 2:
                size = int.from_bytes(await _exact(parent, 4), "big")
                if not 0 < size <= 256:
                    raise BrowserRefused("BROWSER_LAUNCH_REFUSED")
                expected = {
                    "version": 2,
                    "boundary": "shared_owner_container",
                    "chromium_sandbox": self.readiness.chromium_sandbox,
                }
                # Compare canonical bytes as well as JSON types: bool is an int
                # subclass, so ordinary dict equality alone accepts 1 as True.
                raw_ack = await _exact(parent, size)
                if raw_ack != json.dumps(expected, separators=(",", ":")).encode():
                    raise BrowserRefused("BROWSER_LAUNCH_REFUSED")
            elif await _exact(parent, 20) != b'\x00\x00\x00\x10{"guarded":true}':
                raise BrowserRefused("BROWSER_LAUNCH_REFUSED")
        await authority.check_binding(binding)
        return await ConnectedBrowserExecutor.connect(
            parent, binding=binding, broker=broker, terminate=lambda: self._stop(identifier)
        )

    async def close(self) -> None:
        try:
            if self._active is not None:
                await self._stop(self._active)
        finally:
            self._fence()
            if self._supervisor is not None:
                try:
                    await asyncio.to_thread(self._supervisor.wait, timeout=8)
                except subprocess.TimeoutExpired:
                    # Do not claim worker-tree settlement from a dead channel.
                    raise BrowserRefused("BROWSER_LAUNCH_STOP_UNCONFIRMED") from None


class PooledInPodBrowserLauncher:
    """Multi-instance supervisor pool scaling isolated browser workers on demand."""

    def __init__(
        self,
        *,
        readiness: BrowserReadiness,
        network_authority: NetworkAuthorityFactory,
        open_public_web: bool = False,
        max_concurrent: int = 4,
        slot_factory: Callable[..., Any] | None = None,
    ) -> None:
        self._readiness = readiness
        self._network_authority = network_authority
        self._open_public_web = bool(open_public_web)
        self._max_concurrent = max(1, min(6, int(max_concurrent)))
        self._slot_factory = slot_factory or (
            lambda **kwargs: InPodBrowserLauncher.from_container(**kwargs)
        )
        self._pool_lock = asyncio.Lock()
        self._closed = False
        first_slot = self._spawn_slot()
        self._slots: list[Any] = [first_slot]

    def _spawn_slot(self) -> Any:
        return self._slot_factory(
            readiness=self._readiness,
            network_authority=self._network_authority,
            open_public_web=self._open_public_web,
        )

    @property
    def readiness(self) -> BrowserReadiness:
        return self._readiness

    @readiness.setter
    def readiness(self, value: BrowserReadiness) -> None:
        self._readiness = value
        for slot in list(self._slots):
            slot.readiness = value

    async def launch(
        self,
        binding: BrowserBinding,
        *,
        allowed_origins: tuple[str, ...],
        consent: BrowserConsentPort,
        authority: BrowserAuthorityPort,
        open_public_web: bool | None = None,
    ) -> ConnectedBrowserExecutor:
        if self._closed:
            raise BrowserRefused("BROWSER_LAUNCH_UNAVAILABLE")
        self._readiness.require_ready()
        dead_slots: list[Any] = []
        candidate_slots: list[Any] = []
        async with self._pool_lock:
            if self._closed:
                raise BrowserRefused("BROWSER_LAUNCH_UNAVAILABLE")
            alive: list[Any] = []
            for slot in self._slots:
                if getattr(slot, "_closed", False):
                    dead_slots.append(slot)
                else:
                    alive.append(slot)
            self._slots = alive
            candidate_slots = list(self._slots)
        for dead in dead_slots:
            try:
                await dead.close()
            except BaseException:
                pass

        for slot in candidate_slots:
            if getattr(slot, "_closed", False) or getattr(slot, "_active", None) is not None:
                continue
            try:
                return await slot.launch(
                    binding,
                    allowed_origins=allowed_origins,
                    consent=consent,
                    authority=authority,
                    open_public_web=open_public_web,
                )
            except BrowserRefused as exc:
                if exc.code in {"BROWSER_BUSY", "BROWSER_LAUNCH_UNAVAILABLE"}:
                    continue
                raise

        fresh_slot: Any | None = None
        async with self._pool_lock:
            if self._closed:
                raise BrowserRefused("BROWSER_LAUNCH_UNAVAILABLE")
            self._slots = [s for s in self._slots if not getattr(s, "_closed", False)]
            if len(self._slots) >= self._max_concurrent:
                raise BrowserRefused("BROWSER_BUSY")
            fresh_slot = self._spawn_slot()
            self._slots.append(fresh_slot)

        return await fresh_slot.launch(
            binding,
            allowed_origins=allowed_origins,
            consent=consent,
            authority=authority,
            open_public_web=open_public_web,
        )

    async def close(self) -> None:
        async with self._pool_lock:
            self._closed = True
            slots = list(self._slots)
            self._slots.clear()
        first_err: BaseException | None = None
        for slot in slots:
            try:
                await slot.close()
            except BaseException as exc:
                if first_err is None:
                    first_err = exc
        if first_err is not None:
            raise first_err
