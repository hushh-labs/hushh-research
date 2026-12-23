"use client";

import { assertOAuthReturnOrigin, openOAuthWindow } from "@/lib/connections/oauth-window";

const STORAGE_KEY = "one_gmail_oauth_popup_attempt_v1";
const FALLBACK_ATTEMPT_KEY = "one_gmail_oauth_popup_attempt_fallback_v1";
// A localStorage key (not sessionStorage, which does not cross the
// popup/opener boundary) used as a fallback settlement signal. postMessage
// is the primary channel, but if the popup's `window.opener` reference is
// lost (some browsers null it out for popups, or cross-origin heuristics
// interfere), postMessage delivery silently fails. The parent also listens
// for the "storage" event on this key so it can detect settlement even when
// postMessage never arrives.
const FALLBACK_SETTLEMENT_KEY = "one_gmail_oauth_popup_settlement_v1";
const MAX_ATTEMPT_AGE_MS = 15 * 60 * 1000;
const POPUP_NAME = "hushh-gmail-oauth";

export type GmailOAuthPopupAttempt = {
  version: 1;
  attemptId: string;
  startedAt: number;
  ownerId: string;
  purpose?: "read" | "send";
  presentation?: "calendar";
};

export type GmailOAuthPopupSettlement = {
  schemaVersion: 1;
  type: "gmail_oauth_settlement";
  attemptId: string;
  outcome: "succeeded" | "cancelled" | "failed";
  message?: string;
};

function getStorage(target?: Window | null): Storage | null {
  try {
    return target?.sessionStorage ?? null;
  } catch {
    return null;
  }
}

export function getGmailOAuthPopupSessionStorage(
  target?: Window | null,
): Storage | null {
  return getStorage(target);
}

function getFallbackStorage(target?: Window | null): Storage | null {
  try {
    return target?.localStorage ?? null;
  } catch {
    return null;
  }
}

function isAttemptId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 8 &&
    value.length <= 96 &&
    /^[a-zA-Z0-9_-]+$/.test(value)
  );
}

export function createGmailOAuthPopupAttempt(
  ownerId: string,
  purpose: "read" | "send" = "read",
  presentation?: GmailOAuthPopupAttempt["presentation"],
): GmailOAuthPopupAttempt {
  const attemptId =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `gmail_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  return {
    version: 1,
    attemptId,
    startedAt: Date.now(),
    ownerId,
    purpose,
    ...(presentation && { presentation }),
  };
}

export function persistGmailOAuthPopupAttempt(
  target: Window | null | undefined,
  attempt: GmailOAuthPopupAttempt,
): boolean {
  const serialized = JSON.stringify(attempt);
  const targetStorage = getStorage(target);
  const fallbackStorage = getFallbackStorage(target);
  const openerFallbackStorage =
    typeof window !== "undefined" && target !== window
      ? getFallbackStorage(window)
      : null;
  let persisted = false;
  try {
    targetStorage?.setItem(STORAGE_KEY, serialized);
    persisted = Boolean(targetStorage);
  } catch {
    persisted = false;
  }
  try {
    fallbackStorage?.setItem(FALLBACK_ATTEMPT_KEY, serialized);
    persisted = persisted || Boolean(fallbackStorage);
  } catch {
    // The popup fallback is best effort; persist on the opener below so desktop
    // COOP resets or opaque about:blank storage cannot hide the attempt marker.
  }
  try {
    openerFallbackStorage?.setItem(FALLBACK_ATTEMPT_KEY, serialized);
    persisted = persisted || Boolean(openerFallbackStorage);
  } catch {
    // Opener fallback is best effort.
  }
  return persisted;
}

export function readGmailOAuthPopupAttempt(): GmailOAuthPopupAttempt | null {
  if (typeof window === "undefined") return null;
  const targetStorage = getStorage(window);
  const fallbackStorage = getFallbackStorage(window);
  const raw =
    targetStorage?.getItem(STORAGE_KEY) ??
    fallbackStorage?.getItem(FALLBACK_ATTEMPT_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<GmailOAuthPopupAttempt>;
    if (
      parsed.version === 1 &&
      isAttemptId(parsed.attemptId) &&
      typeof parsed.ownerId === "string" &&
      parsed.ownerId.length > 0 &&
      parsed.ownerId.length <= 256 &&
      typeof parsed.startedAt === "number" &&
      Number.isFinite(parsed.startedAt) &&
      (parsed.purpose === undefined ||
        parsed.purpose === "read" ||
        parsed.purpose === "send") &&
      Date.now() - parsed.startedAt >= 0 &&
      Date.now() - parsed.startedAt <= MAX_ATTEMPT_AGE_MS
    ) {
      return parsed as GmailOAuthPopupAttempt;
    }
  } catch {
    // Discard malformed browser state below.
  }
  targetStorage?.removeItem(STORAGE_KEY);
  fallbackStorage?.removeItem(FALLBACK_ATTEMPT_KEY);
  return null;
}

export function clearGmailOAuthPopupAttempt(
  target?: Window | null,
  expectedAttemptId?: string,
): void {
  const resolvedTarget = target ?? (typeof window === "undefined" ? null : window);
  const clear = (storage: Storage | null, key: string) => {
    if (!storage) return;
    if (expectedAttemptId !== undefined) {
      try {
        const raw = storage.getItem(key);
        const value = raw ? JSON.parse(raw) : null;
        if (value?.attemptId !== expectedAttemptId) return;
      } catch { return; }
    }
    storage.removeItem(key);
  };
  // Session and fallback storage can belong to different overlapping attempts.
  // An old popup may clear only its own correlation, not the newer attempt.
  clear(getStorage(resolvedTarget), STORAGE_KEY);
  clear(getFallbackStorage(resolvedTarget), FALLBACK_ATTEMPT_KEY);
}

/**
 * Opens before any asynchronous OAuth preparation so the popup retains the
 * browser's trusted activation. The callback remains on the existing,
 * backend-validated Gmail return URI; this placeholder never becomes an OAuth
 * redirect target.
 */
export function openGmailOAuthPopup(
  attempt: GmailOAuthPopupAttempt,
): Window | null {
  if (typeof window === "undefined") return null;
  // A refused popup falls back to a new tab with the same settlement contract.
  const popup = openOAuthWindow(POPUP_NAME)?.target ?? null;
  if (!popup) return null;

  if (!persistGmailOAuthPopupAttempt(popup, attempt)) {
    popup.close();
    return null;
  }

  try {
    popup.document.title = "Connecting Gmail";
    if (popup.document.body) {
      popup.document.body.textContent = "Opening secure Google sign-in…";
      popup.document.body.style.cssText =
        'margin:0;display:grid;min-height:100vh;place-items:center;background:#0a0a0a;color:#f5f5f5;font:400 16px "Plus Jakarta Sans",system-ui,sans-serif;';
      if (popup.document.head) {
        const fontStyle = popup.document.createElement("style");
        fontStyle.textContent = '@font-face{font-family:"Plus Jakarta Sans";src:url("/fonts/PlusJakartaSans/plus-jakarta-sans-latin-400-normal.woff2") format("woff2");font-style:normal;font-weight:400;font-display:swap;}';
        popup.document.head.appendChild(fontStyle);
      }
    }
    popup.focus();
  } catch {
    // The browser owns focus policy. The retained popup remains usable.
  }
  return popup;
}

/** Navigate only the retained popup to the Google authorization URL. */
export function navigateGmailOAuthPopup(
  popup: Window,
  authorizeUrl: string,
): void {
  assertOAuthReturnOrigin(authorizeUrl);
  popup.location.replace(authorizeUrl);
}

export function isGmailOAuthPopupSettlement(
  value: unknown,
): value is GmailOAuthPopupSettlement {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<GmailOAuthPopupSettlement>;
  return (
    candidate.schemaVersion === 1 &&
    candidate.type === "gmail_oauth_settlement" &&
    isAttemptId(candidate.attemptId) &&
    (candidate.outcome === "succeeded" ||
      candidate.outcome === "cancelled" ||
      candidate.outcome === "failed") &&
    (candidate.message === undefined || typeof candidate.message === "string")
  );
}

/**
 * Callback pages notify only their exact same-origin opener. The payload is a
 * redacted terminal outcome; OAuth codes, state, tokens, connector secrets,
 * vault material, and receipt content never cross this boundary.
 */
export function notifyGmailOAuthPopupOpener(
  settlement: GmailOAuthPopupSettlement,
): boolean {
  if (typeof window === "undefined") return false;
  const opener = window.opener;
  if (!opener) return false;
  try {
    opener.postMessage(settlement, window.location.origin);
    return true;
  } catch {
    return false;
  }
}

/**
 * Fallback settlement channel for when `window.opener` is null/inaccessible
 * (postMessage cannot be delivered). Writing to localStorage fires a
 * same-origin "storage" event on every OTHER tab/window watching this key,
 * including the original opener, even without a direct opener reference.
 * Same redacted terminal-outcome payload as postMessage; no OAuth/vault
 * material crosses this channel either.
 */
export function notifyGmailOAuthPopupOpenerFallback(
  settlement: GmailOAuthPopupSettlement,
): boolean {
  if (typeof window === "undefined") return false;
  try {
    window.localStorage.setItem(
      FALLBACK_SETTLEMENT_KEY,
      JSON.stringify({ ...settlement, sentAt: Date.now() }),
    );
    return true;
  } catch {
    return false;
  }
}

export function consumeStoredGmailOAuthPopupSettlement(
  attemptId: string,
): GmailOAuthPopupSettlement | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(FALLBACK_SETTLEMENT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as GmailOAuthPopupSettlement & {
      sentAt?: number;
    };
    if (
      !isGmailOAuthPopupSettlement(parsed) ||
      parsed.attemptId !== attemptId ||
      typeof parsed.sentAt !== "number" ||
      Date.now() - parsed.sentAt < 0 ||
      Date.now() - parsed.sentAt > MAX_ATTEMPT_AGE_MS
    ) {
      return null;
    }
    window.localStorage.removeItem(FALLBACK_SETTLEMENT_KEY);
    return parsed;
  } catch {
    return null;
  }
}

export function readGmailOAuthPopupSettlementFallback(
  event: StorageEvent,
): GmailOAuthPopupSettlement | null {
  if (event.key !== FALLBACK_SETTLEMENT_KEY || !event.newValue) return null;
  try {
    const parsed = JSON.parse(event.newValue) as unknown;
    return isGmailOAuthPopupSettlement(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
