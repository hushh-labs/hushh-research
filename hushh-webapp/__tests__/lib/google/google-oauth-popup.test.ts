import { afterEach, describe, expect, it, vi } from "vitest";

import {
  calendarAccountHash,
  clearGoogleOAuthAttempt,
  createGoogleOAuthPopupAttempt,
  consumeStoredGoogleOAuthPopupSettlement,
  openGoogleOAuthPopup,
  persistGoogleOAuthSameWindowAttempt,
  readGoogleOAuthPopupAttempt,
  isGoogleOAuthPopupSettlement,
  settleGoogleOAuthPopup,
  hasCalendarMeetingFileGrant,
} from "@/lib/google/google-oauth-popup";

describe("openGoogleOAuthPopup", () => {
  afterEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    vi.restoreAllMocks();
  });

  it("settles the retained window after Google discards the popup opener and session", () => {
    const attempt = {
      version: 1 as const, attemptId: "synthetic-calendar-coop-attempt",
      service: "calendar" as const, startedAt: Date.now(), ownerId: "synthetic-owner",
    };
    const popup = {
      sessionStorage: window.sessionStorage,
      document: { title: "" }, focus: vi.fn(), close: vi.fn(),
    } as unknown as Window;
    vi.spyOn(window, "open").mockReturnValue(popup);
    vi.spyOn(window, "close").mockImplementation(() => undefined);
    expect(openGoogleOAuthPopup(attempt)).toBe(popup);
    window.sessionStorage.clear();
    expect(readGoogleOAuthPopupAttempt()).toEqual(attempt);
    settleGoogleOAuthPopup(attempt, "succeeded");
    expect(consumeStoredGoogleOAuthPopupSettlement(attempt.attemptId)?.outcome).toBe("succeeded");
    expect(readGoogleOAuthPopupAttempt()).toBeNull();
  });

  it("does not clear a newer popup attempt when an earlier callback settles", () => {
    const prior = {
      version: 1 as const, attemptId: "synthetic-prior-attempt", service: "calendar" as const,
      startedAt: Date.now(), ownerId: "synthetic-owner",
    };
    const newer = { ...prior, attemptId: "synthetic-newer-attempt" };
    window.localStorage.setItem("one_google_oauth_popup_attempt_fallback_v1", JSON.stringify(newer));
    clearGoogleOAuthAttempt(prior.attemptId);
    expect(readGoogleOAuthPopupAttempt()).toEqual(newer);
    window.sessionStorage.setItem("one_google_oauth_popup_attempt_v1", "malformed");
    clearGoogleOAuthAttempt(newer.attemptId);
    expect(window.localStorage.getItem("one_google_oauth_popup_attempt_fallback_v1")).toBeNull();
  });
  it("recognizes a fresh Calendar attempt without credentials in metadata", () => {
    const attempt = {
      version: 1,
      attemptId: "synthetic-calendar-attempt",
      service: "calendar",
      startedAt: Date.now(),
      ownerId: "synthetic-owner",
    };
    window.sessionStorage.setItem(
      "one_google_oauth_popup_attempt_v1",
      JSON.stringify(attempt),
    );
    expect(readGoogleOAuthPopupAttempt()).toEqual(attempt);
    window.sessionStorage.removeItem("one_google_oauth_popup_attempt_v1");
  });

  it("accepts optional meeting scopes on first connection without inventing a selected account", () => {
    const attempt = { version: 1, attemptId: "synthetic-first-meeting-attempt",
      service: "calendar", startedAt: Date.now(), ownerId: "synthetic-owner",
      meetingFiles: true };
    window.sessionStorage.setItem("one_google_oauth_popup_attempt_v1", JSON.stringify(attempt));
    expect(readGoogleOAuthPopupAttempt()).toEqual(attempt);
    window.sessionStorage.setItem("one_google_oauth_popup_attempt_v1", JSON.stringify({
      ...attempt, targetAccountId: "default",
    }));
    expect(readGoogleOAuthPopupAttempt()).toBeNull();
  });

  it("preserves explicit popup mode for optional first-connection scopes", () => {
    const attempt = { ...createGoogleOAuthPopupAttempt("calendar", {
      ownerId: "synthetic-owner", meetingFiles: true,
    }), returnMode: "popup" };
    window.sessionStorage.setItem("one_google_oauth_popup_attempt_v1", JSON.stringify(attempt));
    expect(readGoogleOAuthPopupAttempt()).toEqual(attempt);
  });

  const renewal = () => createGoogleOAuthPopupAttempt("calendar", {
    ownerId: "synthetic-owner", accessLevel: "manage", calendarAdditional: true,
    targetAccountId: "second", meetingFiles: true,
  });
  const meetingReturn = {
    accountId: "second", day: "2026-12-16", timeZone: "America/Los_Angeles", filter: "notes" as const, query: "",
  };

  it("round-trips a targeted in-place meeting renewal through both popup stores", () => {
    const attempt = renewal();
    const popup = {
      sessionStorage: window.sessionStorage, document: { title: "" }, focus: vi.fn(), close: vi.fn(),
    } as unknown as Window;
    vi.spyOn(window, "open").mockReturnValue(popup);
    expect(openGoogleOAuthPopup(attempt)).toBe(popup);
    expect(readGoogleOAuthPopupAttempt()).toEqual(attempt);
    window.sessionStorage.clear();
    expect(readGoogleOAuthPopupAttempt()).toEqual(attempt);
  });

  it.each([
    { service: "gmail_read" }, { ownerId: " " }, { accessLevel: undefined },
    { inPlaceMeetingRenewal: undefined }, { inPlaceMeetingRenewal: "true" }, { meetingFiles: undefined },
    { meetingReturn },
    { targetAccountId: undefined }, { targetAccountId: "default" }, { targetAccountId: 123 }, { targetAccountId: "bad/id" },
    { calendarAdditional: undefined }, { returnMode: "same_window" },
    { expectedSubjectSha256: "a".repeat(64) }, { priorGrantGeneration: "prior" },
    { meetingReturn: { ...meetingReturn, accountId: "other" } }, { meetingReturn: {} },
  ])("rejects invalid in-place meeting renewal metadata %j", invalid => {
    window.sessionStorage.setItem("one_google_oauth_popup_attempt_v1", JSON.stringify({ ...renewal(), ...invalid }));
    expect(readGoogleOAuthPopupAttempt()).toBeNull();
  });

  it("requires the original meeting return identity for a library upgrade", () => {
    const attempt = createGoogleOAuthPopupAttempt("calendar", {
      ownerId: "synthetic-owner", accessLevel: "manage", calendarAdditional: true,
      targetAccountId: "second", meetingFiles: true, meetingReturn,
    });
    const key = "one_google_oauth_popup_attempt_v1";
    window.sessionStorage.setItem(key, JSON.stringify(attempt));
    expect(readGoogleOAuthPopupAttempt()).toEqual(attempt);
    for (const invalid of [{ meetingReturn: undefined }, { targetAccountId: "other" },
      { meetingFiles: undefined }, { targetAccountId: undefined }]) {
      window.sessionStorage.setItem(key, JSON.stringify({ ...attempt, ...invalid }));
      expect(readGoogleOAuthPopupAttempt()).toBeNull();
    }
    expect(persistGoogleOAuthSameWindowAttempt(attempt)).toBe(true);
    expect(readGoogleOAuthPopupAttempt()).toEqual({ ...attempt, returnMode: "same_window" });
  });

  it("persists and identifies the same-window Calendar fallback", () => {
    const attempt = {
      version: 1 as const, attemptId: "synthetic-same-window-attempt",
      service: "calendar" as const, startedAt: Date.now(),
      ownerId: "synthetic-owner",
    };
    expect(persistGoogleOAuthSameWindowAttempt(attempt)).toBe(true);
    expect(readGoogleOAuthPopupAttempt()).toEqual({ ...attempt, returnMode: "same_window" });
    clearGoogleOAuthAttempt();
    expect(readGoogleOAuthPopupAttempt()).toBeNull();
  });

  it("accepts Calendar settlements and rejects retired Drive settlements", () => {
    const settlement = {
      schemaVersion: 1,
      type: "google_oauth_settlement",
      attemptId: "synthetic-calendar-attempt",
      service: "calendar",
      outcome: "succeeded",
    };
    expect(isGoogleOAuthPopupSettlement(settlement)).toBe(true);
    expect(
      isGoogleOAuthPopupSettlement({ ...settlement, service: "drive" }),
    ).toBe(false);
  });
  it("stores only an attempt-bound hint for an added Calendar account", async () => {
    const attempt = {
      version: 1 as const, attemptId: "synthetic-calendar-attempt", ownerId: "owner",
      service: "calendar" as const, calendarAdditional: true as const, startedAt: Date.now(),
    };
    vi.spyOn(window, "close").mockImplementation(() => undefined);
    const hash = await calendarAccountHash(attempt, "secondary");
    expect(await calendarAccountHash({ ...attempt, ownerId: "other" }, "secondary")).not.toBe(hash);
    expect(await calendarAccountHash({ ...attempt, attemptId: "another-attempt" }, "secondary")).not.toBe(hash);
    settleGoogleOAuthPopup(attempt, "succeeded", undefined, hash);
    const result = consumeStoredGoogleOAuthPopupSettlement(attempt.attemptId);
    expect(result?.calendarAccountHash).toBe(hash);
    expect(JSON.stringify(result)).not.toContain("secondary");
    expect(isGoogleOAuthPopupSettlement({ ...result, calendarAccountHash: "secondary" })).toBe(false);
    expect(isGoogleOAuthPopupSettlement({ ...result, service: "gmail_read" })).toBe(false);
  });

  it("persists and consumes one callback-owned terminal marker", () => {
    const attempt = {
      version: 1 as const,
      attemptId: "synthetic-calendar-attempt",
      service: "calendar" as const,
      startedAt: Date.now(),
    };
    vi.spyOn(window, "close").mockImplementation(() => undefined);

    settleGoogleOAuthPopup(attempt, "succeeded");

    expect(consumeStoredGoogleOAuthPopupSettlement(attempt.attemptId)).toMatchObject({
      attemptId: attempt.attemptId,
      outcome: "succeeded",
    });
    expect(consumeStoredGoogleOAuthPopupSettlement(attempt.attemptId)).toBeNull();
  });
  it("falls back when a popup cannot persist its settlement attempt", () => {
    const close = vi.fn();
    const popup = {
      close,
      sessionStorage: {
        getItem: vi.fn(() => null),
        setItem: vi.fn(),
      },
    } as unknown as Window;
    vi.spyOn(window, "open").mockReturnValue(popup);

    const result = openGoogleOAuthPopup({
      version: 1,
      attemptId: "calendar-popup-attempt",
      service: "calendar",
      startedAt: Date.now(),
    });

    expect(result).toBeNull();
    expect(close).toHaveBeenCalledOnce();
  });

  it("requires exact meeting and metadata scopes, selected subject and a fresh grant after OAuth", () => {
    const base = { configured: true, connected: true, status: "connected" as const, scope_csv: "",
      accounts: [{ account_id: "calendar-2", google_email: "selected@example.test", connected: true,
        status: "connected" as const, access_level: "read" as const, calendar_list_access: true,
        provider_subject_sha256: "a".repeat(64), grant_generation: "old",
        scope_csv: "https://www.googleapis.com/auth/meetings.space.readonly https://www.googleapis.com/auth/drive.meet.readonly https://www.googleapis.com/auth/drive.metadata.readonly" }] };
    expect(hasCalendarMeetingFileGrant(base, "calendar-2", "a".repeat(64))).toBe(true);
    expect(hasCalendarMeetingFileGrant(base, "default", "a".repeat(64))).toBe(false);
    expect(hasCalendarMeetingFileGrant(base, "calendar-2", "b".repeat(64))).toBe(false);
    expect(hasCalendarMeetingFileGrant(base, "calendar-2", "a".repeat(64), "old")).toBe(false);
    expect(hasCalendarMeetingFileGrant({ ...base, accounts: [{ ...base.accounts[0], grant_generation: "new" }] }, "calendar-2", "a".repeat(64), "old")).toBe(true);
    expect(hasCalendarMeetingFileGrant({ ...base, accounts: [{ ...base.accounts[0], scope_csv: "https://www.googleapis.com/auth/drive.meet.readonly" }] }, "calendar-2", "a".repeat(64))).toBe(false);
    expect(hasCalendarMeetingFileGrant({ ...base, accounts: [{ ...base.accounts[0], scope_csv: "https://www.googleapis.com/auth/meetings.space.readonly https://www.googleapis.com/auth/drive.meet.readonly" }] }, "calendar-2", "a".repeat(64))).toBe(false);
  });
});
