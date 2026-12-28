"""Typed pod/worker adapter over a launcher-owned socket, without readiness authority.

The trusted launcher supplies both ends with the same immutable binding. Existing
BrowserControl owns action approval and observation suppression; the host broker
owns every request, revocation check and consequential network dispatch.
"""

from __future__ import annotations

import asyncio
import base64
import json
import socket
from collections.abc import Awaitable, Callable
from typing import TYPE_CHECKING

from .connected_transport import ConnectedBrowserTransport
from .contracts import (
    BrowserAction,
    BrowserBinding,
    BrowserCursorKind,
    BrowserExecutionScope,
    BrowserFocusedInput,
    BrowserFrame,
    BrowserRefused,
    BrowserRequest,
    BrowserResponse,
    BrowserSessionExecutionPort,
    BrowserTabInfo,
)
from .origin import public_origin
from .session_state import RememberedState

if TYPE_CHECKING:
    from .network import BrowserNetworkBroker


def _bound(payload: dict, binding: BrowserBinding, fields: set[str]) -> None:
    if set(payload) != fields | {"binding"}:
        raise BrowserRefused("BROWSER_BRIDGE_INVALID")
    if payload["binding"] != binding.model_dump(mode="json"):
        raise BrowserRefused("BROWSER_BINDING_REFUSED")


_RECOVERABLE_CREDENTIAL_CHECK_ERRORS = frozenset(
    {
        "BROWSER_CREDENTIAL_TARGET_REFUSED",
        "BROWSER_CREDENTIAL_FORM_REFUSED",
        "BROWSER_CREDENTIAL_ORIGIN_CHANGED",
        "BROWSER_CREDENTIAL_TARGET_CHANGED",
    }
)
_RECOVERABLE_NON_FATAL_OPERATIONS = frozenset({"list_tabs", "session_export", "probe_cursor"})
# Static allowlisted non-uncertain action error codes that may cross the
# worker/host IPC boundary without tearing down the live Chromium session.
_RECOVERABLE_ACTION_ERRORS = frozenset(
    {
        "BROWSER_TAB_NOT_FOUND",
        "BROWSER_TAB_LIMIT_REACHED",
        "BROWSER_NAVIGATION_TIMEOUT",
        "BROWSER_NO_HISTORY",
        "BROWSER_ACTION_FAILED",
        "BROWSER_ACTION_INVALID",
        "BROWSER_COORDINATES_INVALID",
        "BROWSER_NATIVE_ACTION_UNSUPPORTED",
        "BROWSER_WAIT_LIMIT",
    }
)


def _error(exc: Exception, fallback: str) -> dict:
    # No URL, cookie, browser diagnostic or arbitrary exception string crosses.
    return {
        "error": "BROWSER_OUTCOME_UNCERTAIN"
        if isinstance(exc, BrowserRefused) and exc.code == "BROWSER_OUTCOME_UNCERTAIN"
        else fallback
    }


def _origins(raw: object) -> frozenset[str]:
    if (
        not isinstance(raw, list)
        or not 1 <= len(raw) <= 20
        or any(not isinstance(item, str) or len(item) > 4096 for item in raw)
        or len(set(raw)) != len(raw)
        or any(public_origin(item) != item for item in raw)
    ):
        raise BrowserRefused("BROWSER_SESSION_ORIGINS_REFUSED")
    return frozenset(raw)


class ConnectedBrowserExecutor:
    """Host execution port; never launches an unqualified browser itself."""

    def __init__(
        self,
        *,
        binding: BrowserBinding,
        broker: BrowserNetworkBroker,
        terminate: Callable[[], Awaitable[None]],
    ) -> None:
        self._binding, self._broker, self._terminate = binding, broker, terminate
        self._channel: ConnectedBrowserTransport
        self._watcher: asyncio.Task
        self._shutdown: asyncio.Task | None = None
        self._requests = 0
        self._scope: BrowserExecutionScope | None = None
        self._cached_tabs: tuple[BrowserTabInfo, ...] = ()
        self._screencast_sink: Callable[[int, int, int, bytes], None] | None = None

    def bind_screencast_sink(self, sink: Callable[[int, int, int, bytes], None] | None) -> None:
        self._screencast_sink = sink

    async def probe_hover_cursor(
        self, x: int, y: int
    ) -> tuple[BrowserCursorKind, BrowserFocusedInput | None] | None:
        if (
            self._shutdown is not None
            or self._scope is not None
            or not hasattr(self, "_channel")
            or self._channel._closed
            or self._channel._queued > 0
        ):
            return None
        result = await self._call("probe_cursor", action=None, x=int(x), y=int(y), timeout=5)
        raw_cursor = result.get("cursor")
        cursor: BrowserCursorKind = (
            raw_cursor
            if raw_cursor in {"default", "pointer", "text", "not-allowed", "grab"}
            else "default"
        )
        raw_focused = result.get("focused_input")
        focused = (
            BrowserFocusedInput.model_validate(raw_focused)
            if isinstance(raw_focused, dict)
            else None
        )
        return cursor, focused

    def list_tabs(self) -> tuple[BrowserTabInfo, ...]:
        return self._cached_tabs

    async def refresh_tabs(self) -> tuple[BrowserTabInfo, ...]:
        result = await self._call("list_tabs", action=None, timeout=5)
        raw_tabs = result.get("tabs")
        if not isinstance(raw_tabs, list):
            raise BrowserRefused("BROWSER_BRIDGE_INVALID")
        parsed = tuple(
            BrowserTabInfo.model_validate(item) for item in raw_tabs[:6] if isinstance(item, dict)
        )
        self._cached_tabs = parsed
        return parsed

    def bind_scope_validator(self, check: Callable[[BrowserExecutionScope], None]) -> None:
        self._broker.bind_scope_validator(check)

    @property
    def downloads(self):
        return self._broker.downloads

    @classmethod
    async def connect(
        cls,
        connection: socket.socket,
        *,
        binding: BrowserBinding,
        broker: BrowserNetworkBroker,
        terminate: Callable[[], Awaitable[None]],
    ) -> ConnectedBrowserExecutor:
        executor = cls(binding=binding, broker=broker, terminate=terminate)
        try:
            executor._channel = await ConnectedBrowserTransport.connect(connection, executor._fetch)
        except BaseException:
            try:
                await terminate()
            finally:
                await broker.close()
            raise
        executor._watcher = asyncio.create_task(executor._watch(), name="browser-worker-connection")
        return executor

    async def _fetch(self, payload: dict) -> dict:
        try:
            if "screencast" in payload:
                _bound(payload, self._binding, {"screencast"})
                sc = payload["screencast"]
                if (
                    isinstance(sc, dict)
                    and isinstance(sc.get("seq"), int)
                    and isinstance(sc.get("width"), int)
                    and isinstance(sc.get("height"), int)
                    and isinstance(sc.get("jpeg_b64"), str)
                    and 8 <= len(sc["jpeg_b64"]) <= 2 * 1024 * 1024
                    and self._screencast_sink is not None
                ):
                    try:
                        jpeg = base64.b64decode(sc["jpeg_b64"], validate=True)
                        if jpeg.startswith(b"\xff\xd8\xff"):
                            self._screencast_sink(
                                int(sc["seq"]), int(sc["width"]), int(sc["height"]), jpeg
                            )
                    except Exception:
                        pass
                return {"ack": True}
            _bound(
                payload,
                self._binding,
                {"request", "credential_proof"} if "credential_proof" in payload else {"request"},
            )
            self._requests += 1
            # Modern e-commerce / SPA workflows routinely issue 200-400 fetches per
            # page load; keep a bounded ceiling without breaking multi-step chains.
            if self._shutdown is not None or self._requests > 2048:
                raise BrowserRefused("BROWSER_STOPPED")
            request = BrowserRequest.model_validate_json(json.dumps(payload["request"]))
            if request.scope != self._scope:
                raise BrowserRefused("BROWSER_ACTION_SCOPE_REFUSED")
            if request.scope is not None:
                request.scope.remaining()
            response = await self._broker.fetch(
                request, credential_proof=payload.get("credential_proof")
            )
            return dict(response.model_dump(mode="json"))
        except Exception as exc:
            return _error(exc, "BROWSER_NETWORK_REFUSED")

    async def _call(self, operation: str, *, timeout: float = 25, **values: object) -> dict:
        if self._shutdown is not None:
            raise BrowserRefused("BROWSER_STOPPED")
        await self._broker.check_observation()
        try:
            try:
                result = await self._channel.exchange(
                    {
                        "binding": self._binding.model_dump(mode="json"),
                        "operation": operation,
                        **values,
                    },
                    timeout=timeout,
                )
            except Exception:
                # Even observation can overlap an autosave network request.
                raise BrowserRefused("BROWSER_OUTCOME_UNCERTAIN") from None
            await self._broker.check_observation()
            if isinstance(result.get("error"), str) and (
                (
                    operation in {"credential_verify", "credential_prepare"}
                    and result["error"] in _RECOVERABLE_CREDENTIAL_CHECK_ERRORS
                )
                or result["error"] in _RECOVERABLE_ACTION_ERRORS
            ):
                raise BrowserRefused(result["error"])
            if "error" in result:
                raise BrowserRefused(
                    "BROWSER_OUTCOME_UNCERTAIN"
                    if result == {"error": "BROWSER_OUTCOME_UNCERTAIN"}
                    else "BROWSER_EXECUTOR_REFUSED"
                )
            return dict(result)
        except BaseException as exc:
            is_recoverable = isinstance(exc, BrowserRefused) and (
                (
                    operation in {"credential_verify", "credential_prepare"}
                    and exc.code in _RECOVERABLE_CREDENTIAL_CHECK_ERRORS
                )
                or exc.code in _RECOVERABLE_ACTION_ERRORS
                or (
                    operation in _RECOVERABLE_NON_FATAL_OPERATIONS
                    and exc.code not in {"BROWSER_OUTCOME_UNCERTAIN", "BROWSER_BRIDGE_INVALID"}
                )
            )
            if not is_recoverable:
                await self.close()
            raise

    async def initialize(self) -> None:
        if await self._call("initialize", action=None) != {"initialized": True}:
            await self.close()
            raise BrowserRefused("BROWSER_BRIDGE_INVALID")

    async def execute(
        self, action: BrowserAction, *, scope: BrowserExecutionScope | None = None
    ) -> BrowserFrame:
        if scope is not None:
            scope.require_action(action, self._binding)
        self._scope = scope
        try:
            result = await self._call(
                "execute",
                action=action.model_dump(mode="json", exclude_unset=True),
                scope=scope.model_dump(mode="json") if scope is not None else None,
                timeout=scope.remaining() if scope is not None else 25,
            )
        finally:
            self._scope = None
        try:
            frame = BrowserFrame.model_validate_json(json.dumps(result))
            if frame.sequence != action.sequence:
                raise ValueError("unexpected frame sequence")
            return frame
        except ValueError:
            await self.close()
            raise BrowserRefused("BROWSER_BRIDGE_INVALID") from None

    async def export_session(self, approved_origins: frozenset[str]) -> RememberedState:
        origins = _origins(sorted(approved_origins))
        result = await self._call("session_export", origins=sorted(origins), state=None)
        try:
            return RememberedState.model_validate_json(json.dumps(result)).for_origins(origins)
        except (ValueError, BrowserRefused):
            await self.close()
            raise BrowserRefused("BROWSER_SESSION_STATE_REFUSED") from None

    async def require_clear_secret_inputs(self) -> None:
        if await self._call("credential_clear", action=None) != {"cleared": True}:
            raise BrowserRefused("BROWSER_SECRET_CLEANUP_UNCONFIRMED")

    async def harvest_owner_login(self, *, promote_pending: bool = False):
        from .login_capture import TransientCapturedLogin

        result = await self._call(
            "login_harvest", action=None, promote_pending=bool(promote_pending)
        )
        if set(result) != {"captured"}:
            await self.close()
            raise BrowserRefused("BROWSER_BRIDGE_INVALID")
        captured = result["captured"]
        if captured is None:
            return None
        if (
            not isinstance(captured, dict)
            or set(captured) != {"origin", "username", "password"}
            or not all(isinstance(captured[key], str) for key in ("origin", "username", "password"))
        ):
            await self.close()
            raise BrowserRefused("BROWSER_BRIDGE_INVALID")
        try:
            return TransientCapturedLogin.create(
                origin=captured["origin"],
                username=captured["username"],
                password=captured["password"],
            )
        except BrowserRefused:
            return None
        finally:
            captured.clear()

    async def verify_credential_targets(self, request) -> dict:
        result = await self._call("credential_verify", request=request.model_dump(mode="json"))
        if result.get("verified") is not True or set(result) != {"verified", "target"}:
            raise BrowserRefused("BROWSER_CREDENTIAL_TARGET_REFUSED")
        return result["target"]

    async def prepare_credential_lease(self, request, *, binding=None) -> dict:
        result = await self._call("credential_prepare", request=request.model_dump(mode="json"))
        if set(result) != {"id", "public_key", "expires_at"}:
            raise BrowserRefused("BROWSER_CREDENTIAL_EXECUTOR_UNAVAILABLE")
        return result

    async def fill_credentials(self, request, lease, *, scope, check) -> dict:
        if not isinstance(lease.envelope, dict):
            raise BrowserRefused("BROWSER_CREDENTIAL_TRANSIENT_REQUIRED")
        await check()
        self._scope = scope
        self._broker.bind_credential_check(check)
        self._broker.bind_credential_authority(lease.submission)
        try:
            return await self._call(
                "credential_fill",
                request=request.model_dump(mode="json"),
                envelope=lease.envelope,
                target=lease.expected_target,
                scope=scope.model_dump(mode="json"),
                timeout=scope.remaining(),
            )
        finally:
            self._scope = None
            self._broker.bind_credential_check(None)
            self._broker.bind_credential_authority(None)

    async def verify_payment_card_targets(self, request) -> dict:
        result = await self._call("payment_card_verify", request=request.model_dump(mode="json"))
        if result.get("verified") is not True or set(result) != {"verified", "target"}:
            raise BrowserRefused("BROWSER_PAYMENT_CARD_TARGET_REFUSED")
        return result["target"]

    async def prepare_payment_card_lease(self, request, *, binding=None) -> dict:
        result = await self._call("payment_card_prepare", request=request.model_dump(mode="json"))
        if set(result) != {"id", "public_key", "expires_at"}:
            raise BrowserRefused("BROWSER_PAYMENT_CARD_EXECUTOR_UNAVAILABLE")
        return result

    async def fill_payment_card(self, request, lease, *, scope, check) -> dict:
        if not isinstance(lease.envelope, dict):
            raise BrowserRefused("BROWSER_PAYMENT_CARD_TRANSIENT_REQUIRED")
        await check()
        self._scope = scope
        self._broker.bind_credential_check(check)
        try:
            return await self._call(
                "payment_card_fill",
                request=request.model_dump(mode="json"),
                envelope=lease.envelope,
                target=lease.expected_target,
                scope=scope.model_dump(mode="json"),
                timeout=scope.remaining(),
            )
        finally:
            self._scope = None
            self._broker.bind_credential_check(None)

    async def import_session(
        self, state: RememberedState, approved_origins: frozenset[str]
    ) -> None:
        state = state.for_origins(approved_origins)
        result = await self._call(
            "session_import",
            origins=sorted(approved_origins),
            state=state.model_dump(mode="json"),
        )
        if result != {"imported": True}:
            await self.close()
            raise BrowserRefused("BROWSER_SESSION_STATE_REFUSED")

    def _begin_close(self) -> asyncio.Task:
        if self._shutdown is None:
            self._shutdown = asyncio.create_task(self._finish_close(), name="browser-worker-stop")
        return self._shutdown

    async def _watch(self) -> None:
        try:
            await self._channel.wait_closed()
        finally:
            # Do not join here: cleanup itself joins this watcher.
            self._begin_close()

    async def close(self) -> None:
        await asyncio.shield(self._begin_close())

    async def _finish_close(self) -> None:
        try:
            # Out-of-band termination cannot queue behind an in-flight action.
            async with asyncio.timeout(10):
                await self._terminate()
        finally:
            try:
                await self._channel.close()
            finally:
                try:
                    async with asyncio.timeout(5):
                        await self._broker.close()
                finally:
                    await self._watcher


class ConnectedBrowserWorker:
    """Worker dispatcher, composed only after launcher isolation succeeds."""

    def __init__(self, binding: BrowserBinding) -> None:
        self._binding = binding
        self._channel: ConnectedBrowserTransport | None = None
        from .credential_transient import CredentialLeaseKeys

        self._lease_keys = CredentialLeaseKeys(binding)
        # Allow bounded concurrent subresource fetches (4 in-flight) instead of
        # serializing modern SPA asset waterfalls behind a single lock.
        self._network_gate = asyncio.Semaphore(4)
        self._network_requests = 0

    async def fetch(self, request: BrowserRequest, *, credential_proof=None) -> BrowserResponse:
        if self._channel is None:
            raise BrowserRefused("BROWSER_BINDING_REFUSED")
        # Pages load many assets together. Backpressure belongs before the
        # transport queue; a normal burst must not look like a lost dispatch.
        if self._network_requests >= 2048:
            raise BrowserRefused("BROWSER_NETWORK_REFUSED")
        self._network_requests += 1
        try:
            async with asyncio.timeout(request.scope.remaining() if request.scope else 20):
                await self._network_gate.acquire()
        except TimeoutError:
            # This request was never sent; unlike reply loss, it is not uncertain.
            raise BrowserRefused("BROWSER_NETWORK_REFUSED") from None
        try:
            return await self._fetch(request, credential_proof=credential_proof)
        finally:
            self._network_gate.release()

    async def _fetch(self, request: BrowserRequest, *, credential_proof=None) -> BrowserResponse:
        if self._channel is None:
            raise BrowserRefused("BROWSER_BINDING_REFUSED")
        try:
            result = await self._channel.exchange(
                {
                    "binding": self._binding.model_dump(mode="json"),
                    "request": request.model_dump(mode="json"),
                    **(
                        {"credential_proof": credential_proof}
                        if credential_proof is not None
                        else {}
                    ),
                },
                timeout=request.scope.remaining() if request.scope else 20,
            )
            if result == {"error": "BROWSER_NETWORK_REFUSED"}:
                raise BrowserRefused("BROWSER_NETWORK_REFUSED")
            return BrowserResponse.model_validate_json(json.dumps(result))
        except Exception as exc:
            if isinstance(exc, BrowserRefused) and exc.code == "BROWSER_NETWORK_REFUSED":
                raise
            # A lost response is not evidence that transmission did not occur.
            raise BrowserRefused("BROWSER_OUTCOME_UNCERTAIN") from None

    async def serve(self, connection: socket.socket, executor: BrowserSessionExecutionPort) -> None:
        async def command(payload: dict) -> dict:
            try:
                session = payload.get("operation") in {"session_export", "session_import"}
                fields = {"operation", "origins", "state"} if session else {"operation", "action"}
                if payload.get("operation") == "execute":
                    fields.add("scope")
                elif payload.get("operation") == "login_harvest":
                    fields = {"operation", "action", "promote_pending"}
                elif payload.get("operation") == "probe_cursor":
                    fields = {"operation", "action", "x", "y"}
                elif payload.get("operation") == "credential_fill":
                    fields = {"operation", "request", "envelope", "scope", "target"}
                elif payload.get("operation") in {"credential_verify", "credential_prepare"}:
                    fields = {"operation", "request"}
                elif payload.get("operation") == "payment_card_fill":
                    fields = {"operation", "request", "envelope", "scope", "target"}
                elif payload.get("operation") in {"payment_card_verify", "payment_card_prepare"}:
                    fields = {"operation", "request"}
                _bound(payload, self._binding, fields)
                return await self._dispatch(executor, payload)
            except Exception as exc:
                op = payload.get("operation")
                if (
                    op in {"credential_verify", "credential_prepare"}
                    and isinstance(exc, BrowserRefused)
                    and exc.code in _RECOVERABLE_CREDENTIAL_CHECK_ERRORS
                ):
                    fallback = exc.code
                elif (
                    op == "execute"
                    and isinstance(exc, BrowserRefused)
                    and exc.code in _RECOVERABLE_ACTION_ERRORS
                ):
                    fallback = exc.code
                elif op == "credential_verify":
                    fallback = "BROWSER_CREDENTIAL_TARGET_REFUSED"
                else:
                    fallback = "BROWSER_EXECUTOR_REFUSED"
                return _error(exc, fallback)

        try:
            self._channel = await ConnectedBrowserTransport.connect(connection, command)
            bind_sc = getattr(executor, "bind_screencast_sink", None)
            if callable(bind_sc):

                async def _forward_screencast(
                    seq: int, width: int, height: int, b64_data: str
                ) -> None:
                    ch = self._channel
                    if ch is None or ch._closed or ch._queued >= 2:
                        return
                    try:
                        await ch.exchange(
                            {
                                "binding": self._binding.model_dump(mode="json"),
                                "screencast": {
                                    "seq": int(seq),
                                    "width": int(width),
                                    "height": int(height),
                                    "jpeg_b64": b64_data,
                                },
                            },
                            timeout=5,
                        )
                    except Exception:
                        return

                bind_sc(_forward_screencast)
            async with asyncio.timeout(20 * 60):
                await self._channel.wait_closed()
        finally:
            try:
                if self._channel is not None:
                    await self._channel.close()
                else:
                    connection.close()
            finally:
                self._lease_keys.clear()
                await executor.close()

    async def _dispatch(self, executor: BrowserSessionExecutionPort, payload: dict) -> dict:
        match payload["operation"]:
            case "initialize" if payload["action"] is None:
                await executor.initialize()
                return {"initialized": True}
            case "list_tabs" if payload["action"] is None:
                fn = getattr(executor, "list_tabs", None)
                tabs = tuple(fn()) if callable(fn) else ()
                return {"tabs": [tab.model_dump(mode="json") for tab in tabs[:6]]}
            case "probe_cursor" if (
                payload["action"] is None
                and type(payload.get("x")) is int
                and type(payload.get("y")) is int
                and 0 <= payload["x"] <= 1919
                and 0 <= payload["y"] <= 1079
            ):
                probe_fn = getattr(executor, "probe_hover_cursor", None)
                if not callable(probe_fn):
                    return {"cursor": "default", "focused_input": None}
                probed = await probe_fn(payload["x"], payload["y"])
                if not probed:
                    return {"cursor": "default", "focused_input": None}
                c_kind, f_input = probed
                return {
                    "cursor": c_kind,
                    "focused_input": f_input.model_dump(mode="json") if f_input else None,
                }
            case "execute":
                action = BrowserAction.model_validate_json(json.dumps(payload["action"]))
                scope = (
                    BrowserExecutionScope.model_validate(payload["scope"])
                    if payload["scope"] is not None
                    else None
                )
                if scope is not None:
                    scope.require_action(action, BrowserBinding.model_validate(payload["binding"]))
                    self._lease_keys.retire_epoch(scope.control_epoch)
                return dict((await executor.execute(action, scope=scope)).model_dump(mode="json"))
            case "session_export" if payload["state"] is None:
                origins = _origins(payload["origins"])
                state = (await executor.export_session(origins)).for_origins(origins)
                return dict(state.model_dump(mode="json"))
            case "credential_clear" if payload["action"] is None:
                await executor.require_clear_secret_inputs()
                return {"cleared": True}
            case "login_harvest" if (
                payload["action"] is None and type(payload["promote_pending"]) is bool
            ):
                take = getattr(executor, "take_ready_owner_login", None)
                ready = take(promote_pending=payload["promote_pending"]) if callable(take) else None
                return {"captured": None if ready is None else ready.claim_once()}
            case "credential_fill":
                from .credential_bridge import worker_fill

                return await worker_fill(executor, payload, keys=self._lease_keys)
            case "credential_prepare":
                from .credential_contracts import CredentialUseRequest

                request = CredentialUseRequest.model_validate(payload["request"])
                await executor.verify_credential_targets(request)
                return self._lease_keys.prepare(request)
            case "credential_verify":
                from .credential_contracts import CredentialUseRequest

                request = CredentialUseRequest.model_validate_json(json.dumps(payload["request"]))
                target = await executor.verify_credential_targets(request)
                return {"verified": True, "target": target}
            case "payment_card_fill":
                from .credential_bridge import worker_fill_payment_card

                return await worker_fill_payment_card(executor, payload, keys=self._lease_keys)
            case "payment_card_prepare":
                from .credential_contracts import PaymentCardUseRequest

                request = PaymentCardUseRequest.model_validate(payload["request"])
                await executor.verify_payment_card_targets(request)
                return self._lease_keys.prepare(request)
            case "payment_card_verify":
                from .credential_contracts import PaymentCardUseRequest

                request = PaymentCardUseRequest.model_validate_json(json.dumps(payload["request"]))
                target = await executor.verify_payment_card_targets(request)
                return {"verified": True, "target": target}
            case "session_import":
                origins = _origins(payload["origins"])
                state = RememberedState.model_validate_json(json.dumps(payload["state"]))
                await executor.import_session(state.for_origins(origins), origins)
                return {"imported": True}
            case _:
                raise BrowserRefused("BROWSER_ACTION_INVALID")
