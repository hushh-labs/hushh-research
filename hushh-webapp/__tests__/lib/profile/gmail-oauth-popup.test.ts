import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  clearGmailOAuthPopupAttempt,
  consumeStoredGmailOAuthPopupSettlement,
  notifyGmailOAuthPopupOpenerFallback,
  openGmailOAuthPopup,
  readGmailOAuthPopupAttempt,
  type GmailOAuthPopupAttempt,
} from "@/lib/profile/gmail-oauth-popup";

const FALLBACK_ATTEMPT_KEY = "one_gmail_oauth_popup_attempt_fallback_v1";

function makeStorage(options?: { throwOnSet?: boolean }): Storage {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
    getItem: (key: string) => values.get(key) ?? null,
    key: (index: number) => Array.from(values.keys())[index] ?? null,
    removeItem: (key: string) => {
      values.delete(key);
    },
    setItem: (key: string, value: string) => {
      if (options?.throwOnSet) {
        throw new Error("storage blocked");
      }
      values.set(key, value);
    },
  };
}

function makeAttempt(): GmailOAuthPopupAttempt {
  return {
    version: 1,
    attemptId: "gmail-ios-test",
    startedAt: Date.now(),
    ownerId: "user-123",
  };
}

describe("gmail-oauth-popup", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  it("keeps the retained popup open when sessionStorage is blocked but localStorage works", () => {
    const attempt = makeAttempt();
    const fallbackStorage = makeStorage();
    const popup = {
      close: vi.fn(),
      document: { title: "" },
      focus: vi.fn(),
      localStorage: fallbackStorage,
      sessionStorage: makeStorage({ throwOnSet: true }),
    } as unknown as Window;
    vi.spyOn(window, "open").mockReturnValue(popup);

    expect(openGmailOAuthPopup(attempt)).toBe(popup);

    expect(popup.close).not.toHaveBeenCalled();
    expect(fallbackStorage.getItem(FALLBACK_ATTEMPT_KEY)).toBe(
      JSON.stringify(attempt),
    );
  });

  it("shows progress instead of leaving the trusted popup blank", () => {
    const attempt = makeAttempt();
    const popup = {
      close: vi.fn(),
      document: {
        title: "",
        body: { textContent: "", style: { cssText: "" } },
      },
      focus: vi.fn(),
      localStorage: makeStorage(),
      sessionStorage: makeStorage(),
    } as unknown as Window;
    vi.spyOn(window, "open").mockReturnValue(popup);

    openGmailOAuthPopup(attempt);

    expect(popup.document.title).toBe("Connecting Gmail");
    expect(popup.document.body?.textContent).toBe("Opening secure Google sign-in…");
  });

  it("keeps the retained popup open when reading sessionStorage itself throws", () => {
    const attempt = makeAttempt();
    const fallbackStorage = makeStorage();
    const popup = {
      close: vi.fn(),
      document: { title: "" },
      focus: vi.fn(),
      localStorage: fallbackStorage,
    } as unknown as Window;
    Object.defineProperty(popup, "sessionStorage", {
      configurable: true,
      get() {
        throw new Error("sessionStorage getter blocked");
      },
    });
    vi.spyOn(window, "open").mockReturnValue(popup);

    expect(openGmailOAuthPopup(attempt)).toBe(popup);

    expect(popup.close).not.toHaveBeenCalled();
    expect(fallbackStorage.getItem(FALLBACK_ATTEMPT_KEY)).toBe(
      JSON.stringify(attempt),
    );
  });

  it("clears only the requested attempt across session and fallback storage", () => {
    const attempt = makeAttempt();
    window.localStorage.setItem(FALLBACK_ATTEMPT_KEY, JSON.stringify(attempt));

    expect(readGmailOAuthPopupAttempt()).toEqual(attempt);

    const newer = { ...attempt, attemptId: "newer-mail-attempt" };
    window.sessionStorage.setItem("one_gmail_oauth_popup_attempt_v1", JSON.stringify(attempt));
    window.localStorage.setItem(FALLBACK_ATTEMPT_KEY, JSON.stringify(newer));
    clearGmailOAuthPopupAttempt(undefined, attempt.attemptId);
    expect(window.sessionStorage.getItem("one_gmail_oauth_popup_attempt_v1")).toBeNull();
    expect(readGmailOAuthPopupAttempt()).toEqual(newer);

    // Existing explicit, unconditional cleanup retains its compatibility.
    clearGmailOAuthPopupAttempt();
    expect(readGmailOAuthPopupAttempt()).toBeNull();
  });

  it("persists and consumes one callback-owned settlement marker", () => {
    const settlement = {
      schemaVersion: 1 as const,
      type: "gmail_oauth_settlement" as const,
      attemptId: makeAttempt().attemptId,
      outcome: "failed" as const,
    };

    expect(notifyGmailOAuthPopupOpenerFallback(settlement)).toBe(true);
    expect(
      consumeStoredGmailOAuthPopupSettlement(settlement.attemptId),
    ).toMatchObject(settlement);
    expect(consumeStoredGmailOAuthPopupSettlement(settlement.attemptId)).toBeNull();
  });

  it("writes the fallback attempt marker to the opener window even when popup storage is isolated", () => {
    const attempt = makeAttempt();
    const popup = {
      close: vi.fn(),
      document: { title: "" },
      focus: vi.fn(),
      localStorage: makeStorage({ throwOnSet: true }),
      sessionStorage: makeStorage({ throwOnSet: true }),
    } as unknown as Window;
    vi.spyOn(window, "open").mockReturnValue(popup);

    expect(openGmailOAuthPopup(attempt)).toBe(popup);
    expect(popup.close).not.toHaveBeenCalled();
    expect(window.localStorage.getItem(FALLBACK_ATTEMPT_KEY)).toBe(
      JSON.stringify(attempt),
    );
    expect(readGmailOAuthPopupAttempt()).toEqual(attempt);
  });
});
