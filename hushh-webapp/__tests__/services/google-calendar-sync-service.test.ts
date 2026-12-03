import { beforeEach, describe, expect, it, vi } from "vitest";

const apiFetch = vi.hoisted(() => vi.fn());
vi.mock("@/lib/services/api-service", () => ({ ApiService: { apiFetch, ownerPodRequest: vi.fn() } }));
vi.mock("@/lib/one/byoc-isolation", () => ({ ownerRequiresByocIsolation: vi.fn(async () => false) }));

import { GoogleCalendarService } from "@/lib/services/google-calendar-service";

const ok = (body: object) => Response.json(body);
const feed = { sync: { state: "ready", changed: 2, full: false }, change_seq: 4, changes: [], complete: true };

describe("GoogleCalendarService.sync", () => {
  beforeEach(() => apiFetch.mockReset());

  it("posts the position and run flag for the default account with only the Firebase token", async () => {
    apiFetch.mockResolvedValue(ok(feed));
    const result = await GoogleCalendarService.sync({ firebaseIdToken: "firebase", sinceSeq: 3 });
    expect(result.change_seq).toBe(4);
    const [url, init] = apiFetch.mock.calls[0];
    expect(url).toBe("/api/one/calendar/sync");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual({ since_seq: 3, run: true });
    expect(init.headers.Authorization).toBe("Bearer firebase");
    expect(init.headers["X-Hushh-Consent"]).toBeUndefined();
  });

  it("names a selected account and can read the position without starting a run", async () => {
    apiFetch.mockResolvedValue(ok({ ...feed, sync: null }));
    await GoogleCalendarService.sync({ firebaseIdToken: "firebase", sinceSeq: 0, accountId: "work", run: false });
    expect(JSON.parse(apiFetch.mock.calls[0][1].body)).toEqual({ since_seq: 0, run: false, account_id: "work" });
  });

  it.each([
    ["a missing position", { ...feed, change_seq: undefined }],
    ["a negative position", { ...feed, change_seq: -1 }],
    ["a fractional position", { ...feed, change_seq: 1.5 }],
    ["changes that are not a list", { ...feed, changes: "none" }],
    ["no completeness flag", { ...feed, complete: undefined }],
    ["an unknown sync state", { ...feed, sync: { state: "wedged", changed: 0, full: false } }],
    ["an empty answer", null],
  ])("refuses %s instead of trusting it", async (_label, body) => {
    apiFetch.mockResolvedValue(ok(body as object));
    await expect(GoogleCalendarService.sync({ firebaseIdToken: "firebase", sinceSeq: 0 })).rejects.toMatchObject({ reasonCode: "calendar_invalid_response" });
  });
});
