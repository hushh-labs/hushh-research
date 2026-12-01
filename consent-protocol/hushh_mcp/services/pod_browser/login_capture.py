# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Transient in-memory owner login capture during manual browser takeover.

Plaintext credentials never touch disk, logs, screenshots, checkpoints or ADK
context. Buffers stay in memory for at most 600 seconds and are wiped on claim,
dismiss, cancellation, drain or expiry.
"""

from __future__ import annotations

import time
from dataclasses import dataclass, field
from typing import Literal

from pydantic import Field

from .contracts import BrowserRefused, StrictContract
from .origin import public_origin

LOGIN_CAPTURE_TTL_SECONDS = 600.0

# Valid 1x1 transparent PNG used only if password focus precedes any safe frame.
SAFE_PAUSED_PNG = (
    b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
    b"\x08\x06\x00\x00\x00\x1f\x15\xc4\x89\x00\x00\x00\nIDATx\x9cc\x00\x01"
    b"\x00\x00\x05\x00\x01\r\n-\xb4\x00\x00\x00\x00IEND\xaeB`\x82"
)


class BrowserLoginCaptureOffer(StrictContract):
    can_save_login: Literal[True] = True
    origin: str = Field(min_length=8, max_length=2048, repr=False)
    username_hint: str = Field(min_length=1, max_length=128, repr=False)
    expires_at: int = Field(ge=1)


def mask_username_hint(username: str) -> str:
    cleaned = username.strip()
    if not cleaned:
        return "***"
    if "@" in cleaned:
        local, _, domain = cleaned.partition("@")
        prefix = local[:2] if len(local) > 2 else local[:1]
        masked = f"{prefix}***@{domain}" if domain else f"{prefix}***"
        return masked[:128]
    if len(cleaned) <= 2:
        return f"{cleaned[:1]}***"
    return f"{cleaned[:2]}***{cleaned[-1:]}"[:128]


@dataclass
class TransientCapturedLogin:
    origin: str
    username: bytearray = field(repr=False)
    password: bytearray = field(repr=False)
    username_hint: str = field(repr=False)
    expires_at_wall: int = 0
    expires_at_monotonic: float = 0.0

    @classmethod
    def create(
        cls,
        *,
        origin: str,
        username: str,
        password: str,
        wall_clock: float | None = None,
        monotonic_clock: float | None = None,
    ) -> TransientCapturedLogin:
        verified_origin = public_origin(origin)
        clean_user = username.strip()
        if not 1 <= len(clean_user) <= 512 or not 1 <= len(password) <= 4096:
            raise BrowserRefused("BROWSER_LOGIN_CAPTURE_INVALID")
        now_wall = time.time() if wall_clock is None else wall_clock
        now_mono = time.monotonic() if monotonic_clock is None else monotonic_clock
        return cls(
            origin=verified_origin,
            username=bytearray(clean_user.encode("utf-8")),
            password=bytearray(password.encode("utf-8")),
            username_hint=mask_username_hint(clean_user),
            expires_at_wall=int(now_wall + LOGIN_CAPTURE_TTL_SECONDS),
            expires_at_monotonic=now_mono + LOGIN_CAPTURE_TTL_SECONDS,
        )

    def refresh_ttl(
        self, *, wall_clock: float | None = None, monotonic_clock: float | None = None
    ) -> None:
        now_wall = time.time() if wall_clock is None else wall_clock
        now_mono = time.monotonic() if monotonic_clock is None else monotonic_clock
        self.expires_at_wall = int(now_wall + LOGIN_CAPTURE_TTL_SECONDS)
        self.expires_at_monotonic = now_mono + LOGIN_CAPTURE_TTL_SECONDS

    def wipe(self) -> None:
        if self.username:
            self.username[:] = b"\x00" * len(self.username)
        if self.password:
            self.password[:] = b"\x00" * len(self.password)

    def is_usable(self, now_monotonic: float | None = None) -> bool:
        now = time.monotonic() if now_monotonic is None else now_monotonic
        if (
            now >= self.expires_at_monotonic
            or not self.username
            or not self.password
            or all(byte == 0 for byte in self.password)
        ):
            self.wipe()
            return False
        return True

    def offer(self, now_monotonic: float | None = None) -> BrowserLoginCaptureOffer | None:
        if not self.is_usable(now_monotonic):
            return None
        return BrowserLoginCaptureOffer(
            can_save_login=True,
            origin=self.origin,
            username_hint=self.username_hint,
            expires_at=self.expires_at_wall,
        )

    def claim_once(self, now_monotonic: float | None = None) -> dict[str, str]:
        if not self.is_usable(now_monotonic):
            raise BrowserRefused("BROWSER_LOGIN_CAPTURE_UNAVAILABLE")
        try:
            username_text = self.username.decode("utf-8")
            password_text = self.password.decode("utf-8")
            return {
                "origin": self.origin,
                "username": username_text,
                "password": password_text,
            }
        finally:
            self.wipe()


_INSPECT_OWNER_LOGIN_SCRIPT = """() => {
  const getter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.get;
  if (!getter) return { passwordFocused: false, hasNonEmptyPassword: false, candidate: null };
  const shadow = Object.getOwnPropertyDescriptor(Element.prototype, "shadowRoot")?.get;
  let active = document.activeElement;
  while (active && shadow) {
    const inner = shadow.call(active);
    if (!inner || !inner.activeElement) break;
    active = inner.activeElement;
  }
  const passwordFocused = Boolean(
    active instanceof HTMLInputElement && active.type === "password" && !active.disabled
  );
  const inputs = [];
  const roots = [document];
  for (let i = 0; i < roots.length; i++) {
    for (const el of roots[i].querySelectorAll("*")) {
      if (el instanceof HTMLInputElement && !el.disabled) inputs.push(el);
      if (shadow) {
        const nested = shadow.call(el);
        if (nested) roots.push(nested);
      }
    }
  }
  const pwInputs = inputs.filter(el => el.type === "password");
  let chosenPw = null;
  for (const el of pwInputs) {
    const val = getter.call(el);
    if (typeof val === "string" && val.length >= 1 && val.length <= 4096) {
      chosenPw = { el, value: val };
      if (el === active) break;
    }
  }
  const hasNonEmptyPassword = chosenPw !== null;
  if (!chosenPw || location.protocol !== "https:") {
    return { passwordFocused, hasNonEmptyPassword, candidate: null };
  }
  const form = chosenPw.el.form;
  if (form && form.getAttribute("action")) {
    try {
      if (new URL(form.action, location.href).origin !== location.origin) {
        return { passwordFocused, hasNonEmptyPassword, candidate: null };
      }
    } catch {
      return { passwordFocused, hasNonEmptyPassword, candidate: null };
    }
  }
  const scopeInputs = form ? inputs.filter(el => el.form === form) : inputs;
  const userTypes = new Set(["text", "email", "tel", ""]);
  let usernameValue = "";
  for (const el of scopeInputs) {
    if (el === chosenPw.el || !userTypes.has((el.type || "").toLowerCase())) continue;
    if (el.autocomplete === "one-time-code") continue;
    const raw = getter.call(el).trim();
    if (raw.length >= 1 && raw.length <= 512) {
      usernameValue = raw;
      break;
    }
  }
  if (!usernameValue) {
    return { passwordFocused, hasNonEmptyPassword, candidate: null };
  }
  return {
    passwordFocused,
    hasNonEmptyPassword,
    candidate: {
      origin: location.origin,
      username: usernameValue,
      password: chosenPw.value,
    },
  };
}"""


async def inspect_owner_login_dom(page) -> dict:
    try:
        result = await page.evaluate(_INSPECT_OWNER_LOGIN_SCRIPT)
        return result if isinstance(result, dict) else {}
    except Exception:
        return {}
