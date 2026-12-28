"""Bounded Chromium operations in the qualified owner runtime.

Request interception enforces normal application policy. In the shared-owner
configuration it is not containment against a compromised browser process.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import logging
import time
from typing import TYPE_CHECKING, Protocol, cast
from urllib.parse import urlsplit

if TYPE_CHECKING:
    from playwright.async_api import (
        Browser,
        BrowserContext,
        CDPSession,
        Page,
        Playwright,
        StorageState,
    )

from .contracts import (
    BrowserAction,
    BrowserCursorKind,
    BrowserExecutionScope,
    BrowserFocusedInput,
    BrowserFrame,
    BrowserInteractiveRegion,
    BrowserRefused,
    BrowserRequest,
    BrowserResponse,
    BrowserTabInfo,
)
from .origin import public_origin
from .playwright_actions import _argument, perform_action
from .playwright_interception import BrowserRedirects, request_from_event
from .playwright_interception import fulfill_headers as fulfill_headers
from .public_profile import CHROMIUM_LANGUAGES, LANGUAGE, USER_AGENT
from .session_state import RememberedState

logger = logging.getLogger(__name__)


class BrowserFetchPort(Protocol):
    async def fetch(self, request: BrowserRequest) -> BrowserResponse: ...


_TELEMETRY_BEACON_HOSTS = frozenset(
    {
        "cloudflareinsights.com",
        "static.cloudflareinsights.com",
        "stats.wp.com",
        "www.google-analytics.com",
        "analytics.google.com",
        "region1.google-analytics.com",
    }
)
_TELEMETRY_BEACON_PATH_PREFIXES = (
    "/cdn-cgi/rum",
    "/gen_204",
    "/generate_204",
    "/client_204",
    "/g/collect",
    "/j/collect",
    "/ccm/collect",
)


def _is_telemetry_beacon_url(raw_url: str) -> bool:
    try:
        parsed = urlsplit(raw_url)
    except Exception:
        return False
    host = (parsed.hostname or "").strip().lower().rstrip(".")
    path = parsed.path or ""
    if host in _TELEMETRY_BEACON_HOSTS:
        return True
    return any(
        path == prefix or path.startswith(f"{prefix}/")
        for prefix in _TELEMETRY_BEACON_PATH_PREFIXES
    )


_WEBAUTHN_REJECT_INIT_SCRIPT = """
(() => {
  const rejectPasskey = () =>
    Promise.reject(
      new DOMException("Passkeys are unavailable in this browser session.", "NotSupportedError")
    );
  const creds = typeof navigator !== "undefined" ? navigator.credentials : null;
  if (!creds) return;
  for (const method of ["get", "create"]) {
    const original = typeof creds[method] === "function" ? creds[method].bind(creds) : null;
    if (!original) continue;
    Object.defineProperty(creds, method, {
      configurable: true,
      writable: true,
      value(options) {
        if (options && typeof options === "object" && "publicKey" in options && options.publicKey) {
          return rejectPasskey();
        }
        return original(options);
      },
    });
  }
})();
"""


_UI_FEEDBACK_PROBE_JS = """
([ptX, ptY]) => {
  const classifyEditable = (el) => {
    if (!el || typeof el.getBoundingClientRect !== "function") return null;
    const tag = (el.tagName || "").toLowerCase();
    const role = (el.getAttribute?.("role") || "").toLowerCase();
    let kind = null;
    if (tag === "textarea") {
      if (el.disabled || el.readOnly) return null;
      kind = "textarea";
    } else if (tag === "input") {
      if (el.disabled || el.readOnly) return null;
      const t = (el.getAttribute("type") || "text").toLowerCase();
      if (["button", "submit", "reset", "checkbox", "radio", "range", "color", "file", "image", "hidden"].includes(t)) {
        return null;
      }
      kind = t === "password" ? "password" : t === "search" ? "search" : "text";
    } else if (el.isContentEditable) {
      kind = "textarea";
    } else if (["textbox", "searchbox", "combobox"].includes(role) && el.getAttribute?.("aria-disabled") !== "true") {
      kind = role === "searchbox" ? "search" : "text";
    }
    if (!kind) return null;
    const r = el.getBoundingClientRect();
    if (!r || r.width < 4 || r.height < 4) return null;
    const vw = Math.max(320, Math.min(1920, window.innerWidth || 1280));
    const vh = Math.max(240, Math.min(1080, window.innerHeight || 720));
    const x = Math.max(0, Math.min(vw - 1, Math.round(r.left)));
    const y = Math.max(0, Math.min(vh - 1, Math.round(r.top)));
    const width = Math.max(1, Math.min(vw - x, Math.round(r.width)));
    const height = Math.max(1, Math.min(vh - y, Math.round(r.height)));
    return { x, y, width, height, kind };
  };

  const classifyCursor = (el) => {
    let cur = el;
    let depth = 0;
    while (cur && depth < 6) {
      const tag = (cur.tagName || "").toLowerCase();
      if (cur.disabled || cur.getAttribute?.("aria-disabled") === "true") return "not-allowed";
      if (classifyEditable(cur)) return "text";
      if (tag === "label") {
        const ctl = cur.control || cur.querySelector?.("input, textarea, [contenteditable='true'], [role='textbox'], [role='searchbox']");
        if (ctl && classifyEditable(ctl)) return "text";
        return "pointer";
      }
      if (
        tag === "a" ||
        tag === "button" ||
        tag === "summary" ||
        tag === "select" ||
        (tag === "input" && ["button", "submit", "reset", "checkbox", "radio", "file"].includes((cur.getAttribute("type") || "").toLowerCase())) ||
        ["button", "link", "menuitem", "tab", "switch", "checkbox", "radio", "option"].includes((cur.getAttribute?.("role") || "").toLowerCase())
      ) {
        return "pointer";
      }
      cur = cur.parentElement;
      depth += 1;
    }
    if (el && typeof window.getComputedStyle === "function") {
      const css = (window.getComputedStyle(el).cursor || "").toLowerCase();
      if (css.includes("pointer")) return "pointer";
      if (css.includes("text")) return "text";
      if (css.includes("not-allowed") || css.includes("no-drop")) return "not-allowed";
      if (css.includes("grab")) return "grab";
    }
    return "default";
  };

  const active = document.activeElement;
  const focused = classifyEditable(active);
  let target = null;
  if (typeof ptX === "number" && typeof ptY === "number" && Number.isFinite(ptX) && Number.isFinite(ptY)) {
    target = document.elementFromPoint(ptX, ptY);
  }
  const cursor = target ? classifyCursor(target) : (focused ? "text" : "default");

  const vw = Math.max(320, Math.min(1920, window.innerWidth || 1280));
  const vh = Math.max(240, Math.min(1080, window.innerHeight || 720));
  const candidates = document.querySelectorAll(
    'input, textarea, [contenteditable="true"], [contenteditable=""], a[href], button, select, summary, label[for], [role="button"], [role="link"], [role="textbox"], [role="searchbox"], [role="combobox"], [role="tab"], [role="menuitem"], [role="switch"], [role="checkbox"], [role="option"]'
  );
  const rawRegions = [];
  for (let i = 0; i < candidates.length && rawRegions.length < 160; i++) {
    const el = candidates[i];
    if (!el || typeof el.getBoundingClientRect !== "function") continue;
    const r = el.getBoundingClientRect();
    if (!r || r.width < 6 || r.height < 6) continue;
    if (r.right <= 0 || r.bottom <= 0 || r.left >= vw || r.top >= vh) continue;
    const style = typeof window.getComputedStyle === "function" ? window.getComputedStyle(el) : null;
    if (style && (style.visibility === "hidden" || style.display === "none" || style.pointerEvents === "none" || parseFloat(style.opacity || "1") < 0.05)) {
      continue;
    }
    const editable = classifyEditable(el);
    let regionCursor = editable ? "text" : "pointer";
    if (el.disabled || el.getAttribute?.("aria-disabled") === "true") {
      regionCursor = "not-allowed";
    }
    const x = Math.max(0, Math.min(vw - 1, Math.round(r.left)));
    const y = Math.max(0, Math.min(vh - 1, Math.round(r.top)));
    const width = Math.max(1, Math.min(vw - x, Math.round(r.width)));
    const height = Math.max(1, Math.min(vh - y, Math.round(r.height)));
    rawRegions.push({
      x,
      y,
      width,
      height,
      cursor: regionCursor,
      input_kind: editable ? editable.kind : null,
      area: width * height,
    });
  }
  rawRegions.sort((a, b) => {
    if (Boolean(a.input_kind) !== Boolean(b.input_kind)) return a.input_kind ? -1 : 1;
    return a.area - b.area;
  });
  const regions = rawRegions.slice(0, 120).map(({ x, y, width, height, cursor: c, input_kind }) => ({
    x,
    y,
    width,
    height,
    cursor: c,
    input_kind,
  }));
  return { cursor, focused, regions };
}
"""

_HOVER_POINT_PROBE_JS = """
([ptX, ptY]) => {
  const classifyEditable = (el) => {
    if (!el || typeof el.getBoundingClientRect !== "function") return null;
    const tag = (el.tagName || "").toLowerCase();
    const role = (el.getAttribute?.("role") || "").toLowerCase();
    let kind = null;
    if (tag === "textarea") {
      if (el.disabled || el.readOnly) return null;
      kind = "textarea";
    } else if (tag === "input") {
      if (el.disabled || el.readOnly) return null;
      const t = (el.getAttribute("type") || "text").toLowerCase();
      if (["button", "submit", "reset", "checkbox", "radio", "range", "color", "file", "image", "hidden"].includes(t)) return null;
      kind = t === "password" ? "password" : t === "search" ? "search" : "text";
    } else if (el.isContentEditable) {
      kind = "textarea";
    } else if (["textbox", "searchbox", "combobox"].includes(role) && el.getAttribute?.("aria-disabled") !== "true") {
      kind = role === "searchbox" ? "search" : "text";
    }
    if (!kind) return null;
    const r = el.getBoundingClientRect();
    if (!r || r.width < 4 || r.height < 4) return null;
    const vw = Math.max(320, Math.min(1920, window.innerWidth || 1280));
    const vh = Math.max(240, Math.min(1080, window.innerHeight || 720));
    const x = Math.max(0, Math.min(vw - 1, Math.round(r.left)));
    const y = Math.max(0, Math.min(vh - 1, Math.round(r.top)));
    return {
      x,
      y,
      width: Math.max(1, Math.min(vw - x, Math.round(r.width))),
      height: Math.max(1, Math.min(vh - y, Math.round(r.height))),
      kind,
    };
  };
  const classifyCursor = (el) => {
    let cur = el;
    let depth = 0;
    while (cur && depth < 6) {
      const tag = (cur.tagName || "").toLowerCase();
      if (cur.disabled || cur.getAttribute?.("aria-disabled") === "true") return "not-allowed";
      if (classifyEditable(cur)) return "text";
      if (tag === "label") {
        const ctl = cur.control || cur.querySelector?.("input, textarea, [contenteditable='true'], [role='textbox'], [role='searchbox']");
        if (ctl && classifyEditable(ctl)) return "text";
        return "pointer";
      }
      if (
        tag === "a" || tag === "button" || tag === "summary" || tag === "select" ||
        (tag === "input" && ["button", "submit", "reset", "checkbox", "radio", "file"].includes((cur.getAttribute("type") || "").toLowerCase())) ||
        ["button", "link", "menuitem", "tab", "switch", "checkbox", "radio", "option"].includes((cur.getAttribute?.("role") || "").toLowerCase())
      ) return "pointer";
      cur = cur.parentElement;
      depth += 1;
    }
    if (el && typeof window.getComputedStyle === "function") {
      const css = (window.getComputedStyle(el).cursor || "").toLowerCase();
      if (css.includes("pointer")) return "pointer";
      if (css.includes("text")) return "text";
      if (css.includes("not-allowed") || css.includes("no-drop")) return "not-allowed";
      if (css.includes("grab")) return "grab";
    }
    return "default";
  };
  const focused = classifyEditable(document.activeElement);
  const target = (typeof ptX === "number" && typeof ptY === "number" && Number.isFinite(ptX) && Number.isFinite(ptY))
    ? document.elementFromPoint(ptX, ptY)
    : null;
  return { cursor: target ? classifyCursor(target) : (focused ? "text" : "default"), focused };
}
"""


class PlaywrightExecutor:
    def __init__(
        self,
        *,
        network: BrowserFetchPort,
        chromium_sandbox: bool,
        outer_isolated: bool = False,
    ) -> None:
        if type(chromium_sandbox) is not bool or type(outer_isolated) is not bool:
            raise BrowserRefused("BROWSER_EXECUTION_MODE_INVALID")
        self._chromium_sandbox = chromium_sandbox
        self._outer_isolated = outer_isolated
        self._network = network
        self._playwright: Playwright | None = None
        self._browser: Browser | None = None
        self._context: BrowserContext | None = None
        self._page: Page | None = None
        self._uncertain = False
        self._closed = False
        self._cdp: CDPSession | None = None
        self._scope: BrowserExecutionScope | None = None
        self._active_operation: str | None = None
        self._requests: set[asyncio.Task] = set()
        self._navigation_target: tuple[int, str] | None = None
        self._captured_navigation: tuple[int, str] | None = None
        self._main_frame_id: str | None = None
        self._redirects = BrowserRedirects()
        self._credential_targets = None
        self._credential_operation = None
        self._credential_requests: set[str] = set()
        self._last_safe_png: tuple[int, int, bytes] | None = None
        self._pending_owner_login = None
        self._ready_owner_login = None
        self._pages: dict[str, Page] = {}
        self._cdp_sessions: dict[str, CDPSession] = {}
        self._main_frame_ids: dict[str, str] = {}
        self._tab_order: list[str] = []
        self._tab_titles: dict[str, str] = {}
        self._active_tab_id: str | None = None
        self._next_tab_num: int = 1
        self._popup_tasks: set[asyncio.Task] = set()
        self._screencast_sink = None
        self._screencast_seq: int = 0
        self._screencast_active: bool = False
        self._last_screencast_at: float = 0.0
        self._pending_screencast: tuple[int, int, str] | None = None
        self._screencast_flush_task: asyncio.Task | None = None
        self._password_focused_live: bool = False
        self._screencast_tabs: set[str] = set()

    def bind_screencast_sink(self, sink) -> None:
        self._screencast_sink = sink

    @staticmethod
    def _sanitize_tab_url(raw: str | None) -> str:
        if not raw or raw == "about:blank":
            return "about:blank"
        parts = urlsplit(raw)
        if parts.scheme not in {"http", "https"} or not parts.netloc:
            return "about:blank"
        path = parts.path or "/"
        return f"{parts.scheme}://{parts.netloc}{path}"[:2048]

    def list_tabs(self) -> tuple[BrowserTabInfo, ...]:
        tabs: list[BrowserTabInfo] = []
        for tab_id in self._tab_order:
            page = self._pages.get(tab_id)
            if page is None:
                continue
            is_closed = getattr(page, "is_closed", None)
            if callable(is_closed) and is_closed():
                continue
            raw_url = getattr(page, "url", "about:blank")
            url_str = self._sanitize_tab_url(raw_url if isinstance(raw_url, str) else "about:blank")
            title = self._tab_titles.get(tab_id, "")
            tabs.append(
                BrowserTabInfo(
                    tab_id=tab_id,
                    url=url_str,
                    title=title[:160],
                    active=(tab_id == self._active_tab_id),
                )
            )
        return tuple(tabs[:6])

    def _activate_tab(self, tab_id: str) -> Page:
        page = self._pages.get(tab_id)
        cdp = self._cdp_sessions.get(tab_id)
        if page is None or cdp is None:
            raise BrowserRefused("BROWSER_TAB_NOT_FOUND")
        self._active_tab_id = tab_id
        self._page = page
        self._cdp = cdp
        self._main_frame_id = self._main_frame_ids.get(tab_id)
        return page

    async def _ensure_page_screencast(self, tab_id: str, cdp: CDPSession) -> None:
        if self._closed or tab_id in self._screencast_tabs:
            return
        send_fn = getattr(cdp, "send", None)
        on_fn = getattr(cdp, "on", None)
        if not callable(send_fn) or not callable(on_fn):
            return
        try:
            on_fn(
                "Page.screencastFrame",
                lambda event, _cdp=cdp, _tid=tab_id: self._on_screencast_frame(
                    event, cdp=_cdp, tab_id=_tid
                ),
            )
            vp = getattr(self._page, "viewport_size", None)
            max_w = int(vp["width"]) if isinstance(vp, dict) and "width" in vp else 1280
            max_h = int(vp["height"]) if isinstance(vp, dict) and "height" in vp else 720
            await send_fn(
                "Page.startScreencast",
                {
                    "format": "jpeg",
                    "quality": 70,
                    "maxWidth": max(320, min(1920, max_w)),
                    "maxHeight": max(240, min(1080, max_h)),
                    "everyNthFrame": 1,
                },
            )
            self._screencast_tabs.add(tab_id)
        except Exception:
            pass

    async def _restart_page_screencast(self, tab_id: str | None, cdp: CDPSession | None) -> None:
        if self._closed or tab_id is None or cdp is None or tab_id not in self._screencast_tabs:
            return
        send_fn = getattr(cdp, "send", None)
        if not callable(send_fn):
            return
        try:
            vp = getattr(self._page, "viewport_size", None)
            max_w = int(vp["width"]) if isinstance(vp, dict) and "width" in vp else 1280
            max_h = int(vp["height"]) if isinstance(vp, dict) and "height" in vp else 720
            await send_fn("Page.stopScreencast")
            await send_fn(
                "Page.startScreencast",
                {
                    "format": "jpeg",
                    "quality": 70,
                    "maxWidth": max(320, min(1920, max_w)),
                    "maxHeight": max(240, min(1080, max_h)),
                    "everyNthFrame": 1,
                },
            )
        except Exception:
            pass

    def _on_screencast_frame(self, event: object, *, cdp: CDPSession, tab_id: str) -> None:
        if self._closed or not isinstance(event, dict):
            return
        session_id = event.get("sessionId")
        send_fn = getattr(cdp, "send", None)
        if isinstance(session_id, int) and callable(send_fn):
            try:
                ack = send_fn("Page.screencastFrameAck", {"sessionId": session_id})
                if asyncio.iscoroutine(ack):
                    task = asyncio.create_task(ack)
                    self._popup_tasks.add(task)
                    task.add_done_callback(self._popup_tasks.discard)
            except Exception:
                pass
        if (
            tab_id != self._active_tab_id
            or self._password_focused_live
            or self._credential_targets is not None
            or self._screencast_sink is None
        ):
            return
        data = event.get("data")
        if not isinstance(data, str) or not (8 <= len(data) <= 2 * 1024 * 1024):
            return
        self._screencast_active = True
        vp = getattr(self._page, "viewport_size", None)
        width = int(vp["width"]) if isinstance(vp, dict) and "width" in vp else 1280
        height = int(vp["height"]) if isinstance(vp, dict) and "height" in vp else 720
        self._pending_screencast = (width, height, data)
        if self._screencast_flush_task is None or self._screencast_flush_task.done():
            self._screencast_flush_task = asyncio.create_task(self._flush_screencast())

    async def _flush_screencast(self) -> None:
        try:
            while not self._closed and self._pending_screencast is not None:
                elapsed = time.monotonic() - self._last_screencast_at
                if elapsed < 0.050:
                    await asyncio.sleep(0.050 - elapsed)
                if (
                    self._closed
                    or self._password_focused_live
                    or self._credential_targets is not None
                    or self._screencast_sink is None
                ):
                    self._pending_screencast = None
                    return
                item = self._pending_screencast
                self._pending_screencast = None
                if item is None:
                    return
                width, height, b64_data = item
                self._screencast_seq += 1
                self._last_screencast_at = time.monotonic()
                res = self._screencast_sink(self._screencast_seq, width, height, b64_data)
                if asyncio.iscoroutine(res):
                    await res
        except (asyncio.CancelledError, Exception):
            return

    def _drop_tab_state(self, tab_id: str) -> None:
        self._pages.pop(tab_id, None)
        self._cdp_sessions.pop(tab_id, None)
        self._main_frame_ids.pop(tab_id, None)
        self._tab_titles.pop(tab_id, None)
        if tab_id in self._tab_order:
            self._tab_order.remove(tab_id)
        if self._active_tab_id == tab_id:
            if self._tab_order:
                self._activate_tab(self._tab_order[-1])
            else:
                self._active_tab_id = None
                self._page = None
                self._cdp = None
                self._main_frame_id = None

    async def _attach_page(self, page: Page, *, activate: bool = True) -> str:
        context = self._context
        if context is None or self._closed:
            raise BrowserRefused("BROWSER_STOPPED")
        tab_id = f"tab_{self._next_tab_num}"
        self._next_tab_num += 1
        cdp = await context.new_cdp_session(page)
        await cdp.send(
            "Emulation.setUserAgentOverride",
            {"userAgent": USER_AGENT, "acceptLanguage": CHROMIUM_LANGUAGES},
        )
        tree = await cdp.send("Page.getFrameTree")
        frame_id = tree["frameTree"]["frame"]["id"]
        cdp.on("Fetch.requestPaused", lambda event, _cdp=cdp: self._request_paused(event, cdp=_cdp))
        cdp.on("Network.loadingFinished", self._network_finished)
        cdp.on("Network.loadingFailed", lambda event: self._network_finished(event, failed=True))
        await cdp.send("Network.enable")
        if self._screencast_sink is not None:
            await self._ensure_page_screencast(tab_id, cdp)
        await cdp.send(
            "Fetch.enable", {"patterns": [{"urlPattern": "*", "requestStage": "Request"}]}
        )
        page.set_default_timeout(10000)
        page.set_default_navigation_timeout(15000)
        on_fn = getattr(page, "on", None)
        if callable(on_fn):
            on_fn("close", lambda *_args, _tid=tab_id: self._drop_tab_state(_tid))
        self._pages[tab_id] = page
        self._cdp_sessions[tab_id] = cdp
        self._main_frame_ids[tab_id] = frame_id
        self._tab_order.append(tab_id)
        if activate:
            self._activate_tab(tab_id)
        return tab_id

    def _on_context_page(self, page: Page) -> None:
        if (
            self._closed
            or len(self._tab_order) >= 6
            or not (self._scope is not None and self._scope.actor == "owner")
        ):
            close_fn = getattr(page, "close", None)
            if callable(close_fn):
                res = close_fn()
                if asyncio.iscoroutine(res):
                    task = asyncio.create_task(res)
                    self._popup_tasks.add(task)
                    task.add_done_callback(self._popup_tasks.discard)
            return

        async def _adopt() -> None:
            try:
                active_vp = (
                    getattr(self._page, "viewport_size", None) if self._page is not None else None
                )
                if isinstance(active_vp, dict) and "width" in active_vp and "height" in active_vp:
                    set_vp = getattr(page, "set_viewport_size", None)
                    if callable(set_vp):
                        await set_vp(active_vp)
                await self._attach_page(page, activate=True)
                bring = getattr(page, "bring_to_front", None)
                if callable(bring):
                    await bring()
            except Exception:
                try:
                    await page.close()
                except Exception:
                    pass

        task = asyncio.create_task(_adopt())
        self._popup_tasks.add(task)
        task.add_done_callback(self._popup_tasks.discard)

    def _request_paused(self, event: dict, *, cdp: CDPSession | None = None) -> None:
        # Capture synchronously at delivery. Never consult a later input's
        # identity after awaiting. Exact request commitments still need review;
        # this is an execution bound, not proof of JavaScript causality.
        scope, successor = self._redirects.capture(event, self._scope)
        task = asyncio.create_task(self._paused_request(event, scope=scope, cdp=cdp))
        self._requests.add(task)
        task.add_done_callback(self._requests.discard)
        if successor is not None and not successor.done():
            successor.set_result(None)

    def _network_finished(self, event: dict, *, failed: bool = False) -> None:
        self._redirects.finished(event, failed=failed)

    async def _settle_requests(self) -> None:
        await self._redirects.settle(self._requests)

    async def _paused_request(
        self,
        event: dict,
        *,
        scope: BrowserExecutionScope | None = None,
        cdp: CDPSession | None = None,
    ) -> None:
        """Chromium Fetch intercepts every redirect hop; Playwright route does not.

        This internal executor port exposes no CDP commands to the agent. The
        shared owner container does not provide independent Browser isolation.
        """
        request_id = event["requestId"]
        request = event["request"]
        cdp = cdp or self._cdp
        if cdp is None or self._closed:
            return
        try:
            resource_type = event.get("resourceType")
            if resource_type in {"Ping", "CSPReport"}:
                raise BrowserRefused("BROWSER_BACKGROUND_BEACON_BLOCKED")
            if (
                self._credential_targets is None
                and resource_type != "Document"
                and request.get("method") not in {"GET", "HEAD"}
                and (
                    self._active_operation
                    in {"navigate", "observe", "scroll", "hover", "wait", "resize"}
                    or _is_telemetry_beacon_url(str(request.get("url") or ""))
                )
            ):
                raise BrowserRefused("BROWSER_BACKGROUND_BEACON_BLOCKED")
            if (
                self._credential_targets is not None
                and self._credential_targets.submitting
                and event.get("resourceType") == "Document"
                and event.get("frameId") == self._main_frame_id
            ):
                await self._credential_targets.navigation_cleanup.require_receipt()
                self._credential_targets.original_cleared = True
            captured = request_from_event(event, scope)
            proof = None
            if (
                self._credential_targets is not None
                and self._credential_targets.submitting
                and event.get("resourceType") == "Document"
                and event.get("frameId") == self._main_frame_id
            ):
                parent = event.get("redirectedRequestId")
                if parent in self._credential_requests:
                    proof = {
                        "kind": "redirect",
                        "operation_id": self._credential_operation,
                        "request_id": request_id,
                        "parent_request_id": parent,
                    }
                elif not parent:
                    fingerprint = self._credential_targets.navigation_cleanup.authentication
                    if (
                        fingerprint is not None
                        and captured.method == "POST"
                        and captured.url == fingerprint.get("action_url")
                        and hashlib.sha256(captured.body).hexdigest()
                        == fingerprint.get("body_sha256")
                    ):
                        proof = {
                            "kind": "submit",
                            "operation_id": self._credential_operation,
                            "request_id": request_id,
                            **fingerprint,
                        }
            response = (
                await self._network.fetch(captured, credential_proof=proof)
                if proof is not None
                else await self._network.fetch(captured)
            )
            if proof is not None:
                # Framing hint only: the broker remains the credential authority.
                self._credential_requests.add(request_id)
            # Validate original headers, then preserve the multimap in CDP.
            if (
                response.download_id is not None
                and self._navigation_target is not None
                and event.get("resourceType") == "Document"
                and event.get("frameId") == self._main_frame_id
                and request["url"] == self._navigation_target[1]
                and (scope is None or scope.sequence == self._navigation_target[0])
            ):
                self._captured_navigation = self._navigation_target
            fulfill_headers(response.headers)
            self._redirects.prepare(event, response, scope, self._main_frame_id)
            headers = response.headers + (
                (
                    "content-security-policy",
                    "frame-src 'none'; child-src 'none'; worker-src 'none'; object-src 'none'",
                ),
            )
            # Separate CDP targets are not yet qualified. Do not let a document
            # create unbrokered frame/worker targets during normal execution.
            # Existing site CSP remains conjunctive.
            await cdp.send(
                "Fetch.fulfillRequest",
                {
                    "requestId": request_id,
                    "responseCode": response.status,
                    "responseHeaders": [{"name": name, "value": value} for name, value in headers],
                    "body": base64.b64encode(response.body).decode(),
                },
            )
        except Exception as exc:
            self._redirects.discard(request_id)
            if isinstance(exc, BrowserRefused) and exc.code == "BROWSER_OUTCOME_UNCERTAIN":
                self._uncertain = True
            if cdp is not None:
                try:
                    await cdp.send(
                        "Fetch.failRequest",
                        {"requestId": request_id, "errorReason": "BlockedByClient"},
                    )
                except Exception:
                    pass  # closure cannot justify retry or expose a private error

    async def initialize(self) -> None:
        if self._closed:
            raise BrowserRefused("BROWSER_STOPPED")
        if self._browser is not None:
            return
        from playwright.async_api import async_playwright

        try:
            self._playwright = await async_playwright().start()
            if self._closed:
                raise BrowserRefused("BROWSER_STOPPED")
            self._browser = await self._playwright.chromium.launch(
                headless=True,
                chromium_sandbox=self._chromium_sandbox,
                args=[
                    "--disable-dev-shm-usage",
                    "--site-per-process",
                    "--disable-extensions",
                    "--disable-sync",
                    "--no-first-run",
                    "--disable-quic",
                    "--disable-background-networking",
                    "--host-resolver-rules=MAP * ~NOTFOUND",
                    "--webrtc-ip-handling-policy=disable_non_proxied_udp",
                    "--force-webrtc-ip-handling-policy",
                    "--disable-features=BackForwardCache",
                    "--disk-cache-size=33554432",
                    "--media-cache-size=16777216",
                ],
            )
            if self._closed:
                raise BrowserRefused("BROWSER_STOPPED")
            self._context = await self._browser.new_context(
                viewport={"width": 1280, "height": 720},
                service_workers="block",
                accept_downloads=False,
                user_agent=USER_AGENT,
                locale="en-US",
                extra_http_headers={"Accept-Language": LANGUAGE},
            )
            add_init_script = getattr(self._context, "add_init_script", None)
            if callable(add_init_script):
                await add_init_script(_WEBAUTHN_REJECT_INIT_SCRIPT)
            await self._context.route_web_socket("**/*", lambda ws: ws.close())
            first_page = await self._context.new_page()
            await self._attach_page(first_page, activate=True)
            self._context.on("page", self._on_context_page)
        except BaseException as exc:
            await self.close()
            if isinstance(exc, asyncio.CancelledError):
                raise
            raise BrowserRefused("BROWSER_STARTUP_FAILED") from None

    async def _navigate_with_download(
        self, page: Page, action: BrowserAction, timeout_ms: float
    ) -> None:
        destination = _argument(action.url)
        public_origin(destination)
        self._navigation_target = (action.sequence, destination)
        self._captured_navigation = None
        try:
            await page.goto(destination, wait_until="domcontentloaded", timeout=timeout_ms)
        except Exception as exc:
            # Chromium aborts a navigation acknowledged as a captured
            # attachment. No other aborted navigation becomes success.
            if self._captured_navigation != self._navigation_target or "ERR_ABORTED" not in str(
                exc
            ):
                raise
        finally:
            self._navigation_target = self._captured_navigation = None

    async def _inspect_owner_login(self, page: Page, *, pre_action: bool) -> bool:
        if not (self._chromium_sandbox or self._outer_isolated):
            return False
        from .login_capture import TransientCapturedLogin, inspect_owner_login_dom

        inspected = await inspect_owner_login_dom(page)
        password_focused = bool(inspected.get("passwordFocused"))
        has_nonempty_password = bool(inspected.get("hasNonEmptyPassword"))
        candidate = inspected.get("candidate")
        if isinstance(candidate, dict):
            origin = candidate.get("origin")
            username = candidate.get("username")
            password = candidate.get("password")
            if isinstance(origin, str) and isinstance(username, str) and isinstance(password, str):
                try:
                    captured = TransientCapturedLogin.create(
                        origin=origin, username=username, password=password
                    )
                except BrowserRefused:
                    captured = None
                if captured is not None:
                    if self._pending_owner_login is not None:
                        self._pending_owner_login.wipe()
                    self._pending_owner_login = captured
        elif not pre_action and not has_nonempty_password and self._pending_owner_login is not None:
            promoted = self._pending_owner_login
            self._pending_owner_login = None
            promoted.refresh_ttl()
            if self._ready_owner_login is not None:
                self._ready_owner_login.wipe()
            self._ready_owner_login = promoted
        return password_focused

    def take_ready_owner_login(self, *, promote_pending: bool = False):
        if promote_pending and self._pending_owner_login is not None:
            promoted = self._pending_owner_login
            self._pending_owner_login = None
            promoted.refresh_ttl()
            if self._ready_owner_login is not None:
                self._ready_owner_login.wipe()
            self._ready_owner_login = promoted
        ready = self._ready_owner_login
        self._ready_owner_login = None
        return ready

    async def execute(
        self, action: BrowserAction, *, scope: BrowserExecutionScope | None = None
    ) -> BrowserFrame:
        self._scope = None
        page = self._page
        if page is None or page.is_closed():
            raise BrowserRefused("BROWSER_NOT_INITIALIZED")
        if (
            self._screencast_sink is not None
            and self._active_tab_id is not None
            and self._cdp is not None
            and self._active_tab_id not in self._screencast_tabs
        ):
            await self._ensure_page_screencast(self._active_tab_id, self._cdp)
        if self._uncertain:
            raise BrowserRefused("BROWSER_OUTCOME_UNCERTAIN")
        try:
            self._scope = scope
            self._active_operation = action.operation
            self._redirects.begin_action()
            timeout_ms = scope.remaining() * 1000 if scope is not None else 15000
            owner_scope = scope is not None and scope.actor == "owner"
            if owner_scope and action.operation in {"click", "keys", "navigate"}:
                await self._inspect_owner_login(page, pre_action=True)
            if action.operation == "new_tab":
                if len(self._tab_order) >= 6:
                    raise BrowserRefused("BROWSER_TAB_LIMIT_REACHED")
                if self._context is None:
                    raise BrowserRefused("BROWSER_NOT_INITIALIZED")
                prev_vp = getattr(page, "viewport_size", None)
                new_page = await self._context.new_page()
                if isinstance(prev_vp, dict) and "width" in prev_vp and "height" in prev_vp:
                    set_vp = getattr(new_page, "set_viewport_size", None)
                    if callable(set_vp):
                        await set_vp(prev_vp)
                await self._attach_page(new_page, activate=True)
                page = new_page
                if action.url:
                    await self._navigate_with_download(page, action, timeout_ms)
            elif action.operation == "switch_tab":
                target_id = _argument(action.tab_id)
                prev_vp = getattr(page, "viewport_size", None)
                page = self._activate_tab(target_id)
                bring = getattr(page, "bring_to_front", None)
                if callable(bring):
                    await bring()
                cur_vp = getattr(page, "viewport_size", None)
                if (
                    isinstance(prev_vp, dict)
                    and "width" in prev_vp
                    and "height" in prev_vp
                    and cur_vp != prev_vp
                ):
                    set_vp = getattr(page, "set_viewport_size", None)
                    if callable(set_vp):
                        await set_vp(prev_vp)
            elif action.operation == "close_tab":
                target_id = _argument(action.tab_id)
                target_page = self._pages.get(target_id)
                if target_page is None:
                    raise BrowserRefused("BROWSER_TAB_NOT_FOUND")
                prev_vp = getattr(page, "viewport_size", None)
                if len(self._tab_order) <= 1:
                    if self._context is None:
                        raise BrowserRefused("BROWSER_NOT_INITIALIZED")
                    replacement = await self._context.new_page()
                    if isinstance(prev_vp, dict) and "width" in prev_vp and "height" in prev_vp:
                        set_vp = getattr(replacement, "set_viewport_size", None)
                        if callable(set_vp):
                            await set_vp(prev_vp)
                    await self._attach_page(replacement, activate=True)
                self._drop_tab_state(target_id)
                try:
                    close_fn = getattr(target_page, "close", None)
                    if callable(close_fn):
                        await close_fn()
                except Exception:
                    pass
                if self._page is None or self._page.is_closed():
                    raise BrowserRefused("BROWSER_NOT_INITIALIZED")
                page = self._page
            else:
                await perform_action(page, action, timeout_ms, self._navigate_with_download)
                if action.operation == "resize":
                    await self._restart_page_screencast(self._active_tab_id, self._cdp)
            if self._popup_tasks:
                await asyncio.gather(*tuple(self._popup_tasks), return_exceptions=True)
                if self._page is not None and not self._page.is_closed():
                    page = self._page
            if (
                owner_scope
                and self._pending_owner_login is not None
                and action.operation in {"click", "keys"}
            ):
                await asyncio.sleep(0.05)
            await self._settle_requests()
            await self._redirects.wait_for_document(
                page, scope.remaining() * 1000 if scope is not None else timeout_ms
            )
            # Bounded multi-signal page settlement so SPAs finish loading,
            # hydrating, and painting before capturing the frame or returning
            # next steps to the agent.
            wait_load_fn = getattr(page, "wait_for_load_state", None)
            if callable(wait_load_fn) and action.operation in {
                "navigate",
                "go_back",
                "go_forward",
                "open_web_browser",
            }:
                remaining_ms = scope.remaining() * 1000 if scope is not None else float(timeout_ms)
                try:
                    await wait_load_fn("load", timeout=min(4000.0, max(300.0, remaining_ms * 0.45)))
                except Exception:
                    pass
                await asyncio.sleep(0.18)
                await self._settle_requests()
            elif not owner_scope and action.operation in {"click", "keys"}:
                await asyncio.sleep(0.12)
                await self._settle_requests()
            elif self._requests:
                await self._settle_requests()
            eval_fn = getattr(page, "evaluate", None)
            if callable(eval_fn) and action.operation in {
                "navigate",
                "go_back",
                "go_forward",
                "click",
            }:
                try:
                    if owner_scope and action.operation == "click" and not self._requests:
                        await asyncio.wait_for(
                            eval_fn("() => new Promise(r => requestAnimationFrame(r))"),
                            timeout=0.05,
                        )
                    else:
                        await asyncio.wait_for(
                            eval_fn(
                                "() => Promise.race(["
                                "  (document.fonts && document.fonts.ready ? document.fonts.ready : Promise.resolve())"
                                "    .then(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))),"
                                "  new Promise(r => setTimeout(r, 320))"
                                "])"
                            ),
                            timeout=0.45,
                        )
                except Exception:
                    pass
            if self._active_tab_id is not None:
                title_fn = getattr(page, "title", None)
                if callable(title_fn):
                    try:
                        raw_title = await title_fn()
                        if isinstance(raw_title, str):
                            self._tab_titles[self._active_tab_id] = raw_title.strip()[:160]
                    except Exception:
                        pass
            password_focused = (
                await self._inspect_owner_login(page, pre_action=False) if owner_scope else False
            )
            self._password_focused_live = password_focused
            if password_focused:
                self._pending_screencast = None
            viewport = page.viewport_size
            if not isinstance(viewport, dict):
                raise BrowserRefused("BROWSER_ACTION_FAILED")
            vp_width = viewport["width"]
            vp_height = viewport["height"]
            if password_focused:
                from .login_capture import SAFE_PAUSED_PNG

                png = (
                    self._last_safe_png[2]
                    if self._last_safe_png is not None
                    and self._last_safe_png[:2] == (vp_width, vp_height)
                    else SAFE_PAUSED_PNG
                )
            elif (
                owner_scope
                and self._screencast_active
                and action.operation in {"type", "scroll", "hover"}
                and not action.press_enter
                and self._last_safe_png is not None
                and self._last_safe_png[:2] == (vp_width, vp_height)
            ):
                png = self._last_safe_png[2]
            else:
                png: bytes | None = None
                last_shot_exc: Exception | None = None
                for retry_idx, backoff_s in enumerate((0.0, 0.12, 0.25, 0.45)):
                    if retry_idx > 0:
                        wait_load = getattr(page, "wait_for_load_state", None)
                        if callable(wait_load):
                            try:
                                await wait_load(
                                    "domcontentloaded",
                                    timeout=min(
                                        2500.0,
                                        max(400.0, scope.remaining() * 1000 if scope else 2500.0),
                                    ),
                                )
                            except Exception:
                                pass
                        await asyncio.sleep(backoff_s)
                        await self._settle_requests()
                        password_focused = (
                            await self._inspect_owner_login(page, pre_action=False)
                            if owner_scope
                            else False
                        )
                        if password_focused:
                            from .login_capture import SAFE_PAUSED_PNG

                            png = (
                                self._last_safe_png[2]
                                if self._last_safe_png is not None
                                and self._last_safe_png[:2] == (vp_width, vp_height)
                                else SAFE_PAUSED_PNG
                            )
                            break
                    shot_timeout = scope.remaining() * 1000 if scope is not None else 10000
                    try:
                        png = await page.screenshot(type="png", timeout=shot_timeout)
                        self._last_safe_png = (vp_width, vp_height, png)
                        break
                    except Exception as shot_exc:
                        last_shot_exc = shot_exc
                if png is None:
                    if (
                        not page.is_closed()
                        and not self._uncertain
                        and self._last_safe_png is not None
                        and self._last_safe_png[:2] == (vp_width, vp_height)
                    ):
                        png = self._last_safe_png[2]
                    elif last_shot_exc is not None:
                        raise last_shot_exc
                    else:
                        raise BrowserRefused("BROWSER_ACTION_FAILED")
            if self._requests or not owner_scope:
                await self._settle_requests()
            if self._uncertain:
                raise BrowserRefused("BROWSER_OUTCOME_UNCERTAIN")
            if page.url != "about:blank":
                public_origin(page.url.split("#", 1)[0])
            ui_cursor: BrowserCursorKind = "default"
            ui_focused: BrowserFocusedInput | None = None
            ui_regions: tuple[BrowserInteractiveRegion, ...] = ()
            if not password_focused:
                ui_cursor, ui_focused, ui_regions = await self._inspect_ui_feedback(
                    page, action.x, action.y
                )
            return BrowserFrame(
                sequence=action.sequence,
                width=vp_width,
                height=vp_height,
                url=page.url,
                png=png,
                cursor=ui_cursor,
                focused_input=ui_focused,
                interactive_regions=ui_regions,
            )
        except asyncio.CancelledError:
            # A cancelled chain cannot be reused with cancelled successor
            # futures or acquire authority from another action.
            await self.close()
            raise
        except BrowserRefused:
            raise
        except Exception as exc:
            # Content-free diagnostic only: never log URLs, page content, or user input.
            logger.warning(
                "pod_browser.executor.action_error op=%s exc_type=%s uncertain=%s",
                action.operation,
                type(exc).__name__,
                self._uncertain,
            )
            if self._uncertain:
                raise BrowserRefused("BROWSER_OUTCOME_UNCERTAIN") from None
            if isinstance(exc, TimeoutError) or type(exc).__name__ == "TimeoutError":
                raise BrowserRefused("BROWSER_NAVIGATION_TIMEOUT") from None
            raise BrowserRefused("BROWSER_ACTION_FAILED") from None
        finally:
            self._scope = None
            self._active_operation = None

    async def close(self) -> None:
        self._closed = True
        self._active_operation = None
        self._pending_screencast = None
        self._screencast_tabs.clear()
        if self._screencast_flush_task is not None and not self._screencast_flush_task.done():
            self._screencast_flush_task.cancel()
        self._credential_requests.clear()
        self._last_safe_png = None
        if self._pending_owner_login is not None:
            self._pending_owner_login.wipe()
            self._pending_owner_login = None
        if self._ready_owner_login is not None:
            self._ready_owner_login.wipe()
            self._ready_owner_login = None
        pending = tuple(
            task
            for task in (*self._requests, *self._popup_tasks)
            if task is not asyncio.current_task()
        )
        for task in pending:
            task.cancel()
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)
        self._requests.clear()
        self._popup_tasks.clear()
        self._pages.clear()
        self._cdp_sessions.clear()
        self._main_frame_ids.clear()
        self._tab_order.clear()
        self._tab_titles.clear()
        self._active_tab_id = None
        self._redirects.close()
        self._scope = None
        browser, playwright = self._browser, self._playwright
        self._cdp = None
        self._browser = self._context = self._page = self._playwright = None
        try:
            if browser is not None:
                await browser.close()
        finally:
            if playwright is not None:
                await playwright.stop()

    async def _inspect_ui_feedback(
        self, page: Page, x: int | None = None, y: int | None = None
    ) -> tuple[BrowserCursorKind, BrowserFocusedInput | None, tuple[BrowserInteractiveRegion, ...]]:
        eval_fn = getattr(page, "evaluate", None)
        if not callable(eval_fn):
            return "default", None, ()
        try:
            raw = await asyncio.wait_for(
                eval_fn(_UI_FEEDBACK_PROBE_JS, [x, y]),
                timeout=0.18,
            )
            if not isinstance(raw, dict):
                return "default", None, ()
            raw_cursor = raw.get("cursor")
            cursor: BrowserCursorKind = (
                raw_cursor
                if raw_cursor in {"default", "pointer", "text", "not-allowed", "grab"}
                else "default"
            )
            raw_focused = raw.get("focused")
            focused: BrowserFocusedInput | None = None
            if isinstance(raw_focused, dict):
                kind = raw_focused.get("kind")
                if kind in {"text", "password", "textarea", "search"}:
                    focused = BrowserFocusedInput(
                        x=int(raw_focused["x"]),
                        y=int(raw_focused["y"]),
                        width=int(raw_focused["width"]),
                        height=int(raw_focused["height"]),
                        kind=kind,
                    )
            regions: list[BrowserInteractiveRegion] = []
            raw_regions = raw.get("regions")
            if isinstance(raw_regions, list):
                for item in raw_regions[:120]:
                    if not isinstance(item, dict):
                        continue
                    rc = item.get("cursor")
                    ik = item.get("input_kind")
                    if rc not in {"text", "pointer", "not-allowed", "grab"}:
                        continue
                    if ik is not None and ik not in {"text", "password", "textarea", "search"}:
                        ik = None
                    try:
                        regions.append(
                            BrowserInteractiveRegion(
                                x=int(item["x"]),
                                y=int(item["y"]),
                                width=int(item["width"]),
                                height=int(item["height"]),
                                cursor=rc,
                                input_kind=ik,
                            )
                        )
                    except Exception:
                        continue
            return cursor, focused, tuple(regions)
        except Exception:
            return "default", None, ()

    async def probe_hover_cursor(
        self, x: int, y: int
    ) -> tuple[BrowserCursorKind, BrowserFocusedInput | None]:
        page = self._page
        if self._closed or self._uncertain or self._active_operation is not None or page is None:
            return "default", None
        is_closed = getattr(page, "is_closed", None)
        if callable(is_closed) and is_closed():
            return "default", None
        eval_fn = getattr(page, "evaluate", None)
        if not callable(eval_fn):
            return "default", None
        try:
            raw = await asyncio.wait_for(
                eval_fn(_HOVER_POINT_PROBE_JS, [x, y]),
                timeout=0.15,
            )
            if not isinstance(raw, dict):
                return "default", None
            raw_cursor = raw.get("cursor")
            cursor: BrowserCursorKind = (
                raw_cursor
                if raw_cursor in {"default", "pointer", "text", "not-allowed", "grab"}
                else "default"
            )
            raw_focused = raw.get("focused")
            focused: BrowserFocusedInput | None = None
            if isinstance(raw_focused, dict):
                kind = raw_focused.get("kind")
                if kind in {"text", "password", "textarea", "search"}:
                    focused = BrowserFocusedInput(
                        x=int(raw_focused["x"]),
                        y=int(raw_focused["y"]),
                        width=int(raw_focused["width"]),
                        height=int(raw_focused["height"]),
                        kind=kind,
                    )
            return cursor, focused
        except Exception:
            return "default", None

    def bind_scope_validator(self, check):
        binder = getattr(self._network, "bind_scope_validator", None)
        if binder is not None:
            binder(check)

    async def _refresh_main_frame_id(self) -> str | None:
        if self._cdp is None:
            return self._main_frame_id
        try:
            tree = await self._cdp.send("Page.getFrameTree")
            if isinstance(tree, dict):
                frame_id = tree.get("frameTree", {}).get("frame", {}).get("id")
                if isinstance(frame_id, str) and frame_id:
                    self._main_frame_id = frame_id
        except Exception:
            pass
        return self._main_frame_id

    async def require_clear_secret_inputs(self) -> None:
        from .playwright_credentials import require_clear_inputs

        if self._page is None or self._page.is_closed():
            raise BrowserRefused("BROWSER_NOT_INITIALIZED")
        await self._refresh_main_frame_id()
        await require_clear_inputs(self._page, cdp=self._cdp, frame_id=self._main_frame_id)

    async def fill_credentials(self, request, lease, *, scope, check) -> dict:
        from .playwright_credentials import PrivateEntryTargets

        page = self._page
        if page is None or page.is_closed() or not (self._chromium_sandbox or self._outer_isolated):
            raise BrowserRefused("BROWSER_CREDENTIAL_EXECUTION_UNQUALIFIED")
        from .playwright_secret_cleanup import SerializedFormCleanup

        if self._cdp is None or self._main_frame_id is None:
            raise BrowserRefused("BROWSER_SECRET_CLEANUP_UNCONFIRMED")
        targets = PrivateEntryTargets(
            page,
            request,
            navigation_cleanup=SerializedFormCleanup(
                self._cdp, self._main_frame_id, expected_target=lease.expected_target
            ),
        )
        binder = getattr(self._network, "bind_credential_authority", None)
        if binder is not None:
            binder(lease.submission)
        self._credential_operation = request.operation_id
        self._credential_requests.clear()
        self._credential_targets = targets
        self._scope = scope
        try:
            await check()
            await targets.verify()
            self._redirects.begin_action()
            await targets.fill_submit(lease, check=check)
            if targets.navigation_cleanup is not None:
                await targets.navigation_cleanup.require_receipt()
                targets.original_cleared = True
            submit_deadline = time.monotonic() + min(5.0, scope.remaining())
            while (
                not self._credential_requests
                and not self._requests
                and not self._uncertain
                and time.monotonic() < submit_deadline
            ):
                await asyncio.sleep(0.02)
            await self._settle_requests()
            await self._redirects.wait_for_document(page, scope.remaining() * 1000)
            await self._settle_requests()
            refreshed_frame = await self._refresh_main_frame_id()
            if refreshed_frame is not None and targets.navigation_cleanup is not None:
                targets.navigation_cleanup.frame_id = refreshed_frame
            if self._uncertain:
                raise BrowserRefused("BROWSER_OUTCOME_UNCERTAIN")
            await check()
            await targets.clear_selected()
            await targets.reject_echo(lease)
            return {"submitted": True, "cleared": True}
        except asyncio.CancelledError:
            raise
        except BrowserRefused:
            raise
        except Exception:
            raise BrowserRefused("BROWSER_CREDENTIAL_ENTRY_FAILED") from None
        finally:
            try:
                await targets.clear()
            finally:
                self._credential_targets = None
                self._credential_operation = None
                self._credential_requests.clear()
                if binder is not None:
                    binder(None)
                self._scope = None

    async def verify_credential_targets(self, request) -> dict:
        from .playwright_credentials import PrivateEntryTargets

        if (
            self._page is None
            or self._page.is_closed()
            or not (self._chromium_sandbox or self._outer_isolated)
        ):
            raise BrowserRefused("BROWSER_CREDENTIAL_EXECUTION_UNQUALIFIED")
        from .playwright_secret_cleanup import SerializedFormCleanup

        if self._cdp is None or self._main_frame_id is None:
            raise BrowserRefused("BROWSER_SECRET_CLEANUP_UNCONFIRMED")
        targets = PrivateEntryTargets(
            self._page,
            request,
            navigation_cleanup=SerializedFormCleanup(self._cdp, self._main_frame_id),
        )
        try:
            await targets.verify()
            return targets.target_receipt
        finally:
            # Verification never changes the selected inputs or takes a frame.
            for element in targets.elements.values():
                await element.dispose()
            await targets.navigation_cleanup.close()

    async def verify_payment_card_targets(self, request) -> dict:
        from .origin import public_origin

        page = self._page
        if page is None or page.is_closed() or not (self._chromium_sandbox or self._outer_isolated):
            raise BrowserRefused("BROWSER_CREDENTIAL_EXECUTION_UNQUALIFIED")
        if public_origin(page.url) != request.origin:
            raise BrowserRefused("BROWSER_PAYMENT_CARD_ORIGIN_MISMATCH")
        points = {
            "cardholder_name": request.targets.cardholder_name,
            "pan": request.targets.pan,
            "expiry_month": request.targets.expiry_month,
            "expiry_year": request.targets.expiry_year,
            **({"cvv": request.targets.cvv} if request.targets.cvv else {}),
        }
        for name, pt in points.items():
            ok = await page.evaluate(
                """([x, y]) => {
                    const el = document.elementFromPoint(x, y);
                    if (!el) return false;
                    const tag = (el.tagName || '').toLowerCase();
                    if (tag === 'select' || tag === 'textarea') return true;
                    if (tag === 'input') {
                        const type = (el.getAttribute('type') || 'text').toLowerCase();
                        return !['submit', 'button', 'reset', 'image', 'hidden'].includes(type);
                    }
                    return false;
                }""",
                [pt.x, pt.y],
            )
            if not ok:
                raise BrowserRefused(f"BROWSER_PAYMENT_CARD_TARGET_INVALID:{name}")
        return {"origin": request.origin, "fields": sorted(points)}

    async def fill_payment_card(self, request, lease, *, scope, check) -> dict:
        """Fill verified checkout card inputs directly and return WITHOUT submitting."""
        page = self._page
        if page is None or page.is_closed() or not (self._chromium_sandbox or self._outer_isolated):
            raise BrowserRefused("BROWSER_CREDENTIAL_EXECUTION_UNQUALIFIED")
        self._scope = scope
        try:
            await check()
            await self.verify_payment_card_targets(request)
            field_entries = [
                ("cardholder_name", request.targets.cardholder_name, lease.cardholder_name),
                ("pan", request.targets.pan, lease.pan),
                ("expiry_month", request.targets.expiry_month, lease.expiry_month),
                ("expiry_year", request.targets.expiry_year, lease.expiry_year),
            ]
            if request.targets.cvv is not None and lease.cvv is not None:
                field_entries.append(("cvv", request.targets.cvv, lease.cvv))
            for _name, pt, raw_val in field_entries:
                await check()
                await page.mouse.click(pt.x, pt.y)
                await page.keyboard.press("Meta+A")
                await page.keyboard.press("Control+A")
                await page.keyboard.insert_text(raw_val.decode("utf-8"))
            return {"filled": True, "submitted": False, "cleared": True}
        except asyncio.CancelledError:
            raise
        except BrowserRefused:
            raise
        except Exception:
            raise BrowserRefused("BROWSER_PAYMENT_CARD_ENTRY_FAILED") from None
        finally:
            lease.clear()
            self._scope = None

    async def export_session(self, approved_origins: frozenset[str]) -> RememberedState:
        import time

        from .session_state import persistent_state

        if self._context is None or self._closed:
            raise BrowserRefused("BROWSER_NOT_INITIALIZED")
        # No path, IndexedDB, profile, passkey or cache export.
        return persistent_state(
            dict(await self._context.storage_state()), approved_origins, now=time.time()
        )

    async def import_session(
        self, state: RememberedState, approved_origins: frozenset[str]
    ) -> None:
        if self._context is None or self._closed:
            raise BrowserRefused("BROWSER_NOT_INITIALIZED")
        if not isinstance(state, RememberedState):
            raise BrowserRefused("BROWSER_SESSION_STATE_REFUSED")
        state = state.for_origins(approved_origins)
        # Existing page may contain another account's storage: never merge state.
        # set_storage_state replaces the supported state on pinned Playwright.
        await self._context.set_storage_state(
            storage_state=cast("StorageState", state.model_dump(mode="json"))
        )
