import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  ownerPodRequest: vi.fn(),
  sessionUsesPrivateConnectorCustody: vi.fn(),
}));

vi.mock("@/lib/services/api-service", () => ({
  ApiService: {
    apiFetch: mocks.apiFetch,
    ownerPodRequest: mocks.ownerPodRequest,
  },
}));

vi.mock("@/lib/one/connector-custody", async () => {
  const actual = await vi.importActual<typeof import("@/lib/one/connector-custody")>(
    "@/lib/one/connector-custody",
  );
  return {
    ...actual,
    sessionUsesPrivateConnectorCustody: mocks.sessionUsesPrivateConnectorCustody,
  };
});

import {
  invitationResourceKey,
  invitationSnapshot,
  loadInvitationResource,
} from "@/lib/calendar/calendar-invitations-resource";
import { CacheService } from "@/lib/services/cache-service";
import { GoogleCalendarError } from "@/lib/services/google-calendar-service";
import { PrivateGoogleUnsupportedError } from "@/lib/services/private-google-connections";

const PRIVATE_EVENT_ID = "a".repeat(64);

function jsonResponse(body: object, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("loadInvitationResource custody routing", () => {
  beforeEach(() => {
    CacheService.getInstance().clear();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("loads invitations via the private pod reader and never throws PrivateGoogleUnsupportedError", async () => {
    mocks.sessionUsesPrivateConnectorCustody.mockResolvedValue(true);
    mocks.ownerPodRequest.mockResolvedValue(
      jsonResponse({
        account_email: "owner@example.test",
        events: [
          {
            id: PRIVATE_EVENT_ID,
            title: "Private Pod Design Review",
            start: { dateTime: "2030-10-14T10:00:00Z" },
            end: { dateTime: "2030-10-14T10:45:00Z" },
            response_status: "needsAction",
            can_respond: true,
            conflicts: [],
            organizer: { email: "priya@example.test", display_name: "Priya" },
          },
        ],
        pending_count: 1,
        unreadable_calendars: [],
        start_at: "2030-10-13T00:00:00Z",
        end_at: "2030-10-16T00:00:00Z",
        time_zone: "UTC",
      }),
    );

    const key = invitationResourceKey("owner-private", ["default", "2030-10-14"]);
    const result = await loadInvitationResource(
      key,
      {
        firebaseIdToken: "synthetic-firebase",
        timeZone: "UTC",
        accountId: "default",
        startAt: "2030-10-13T00:00:00Z",
        endAt: "2030-10-16T00:00:00Z",
        isEffectCurrent: () => true,
      },
      "owner@example.test",
    );

    expect(mocks.ownerPodRequest).toHaveBeenCalledTimes(1);
    expect(mocks.ownerPodRequest.mock.calls[0]?.[0]).toBe("calendar/invitations");
    expect(mocks.apiFetch).not.toHaveBeenCalled();
    expect(result.events).toHaveLength(1);
    expect(result.events[0]?.id).toBe(PRIVATE_EVENT_ID);
    expect(result.events[0]?.calendar_id).toBe("");
    expect(result.events[0]?.organizer).toEqual({
      email: "priya@example.test",
      displayName: "Priya",
    });
    expect(result.complete).toBe(true);
    expect(invitationSnapshot(key)?.data.events[0]?.title).toBe("Private Pod Design Review");
  });

  it("omits window bounds cleanly on private pods when caller passes no startAt/endAt", async () => {
    mocks.sessionUsesPrivateConnectorCustody.mockResolvedValue(true);
    mocks.ownerPodRequest.mockResolvedValue(
      jsonResponse({
        account_email: "owner@example.test",
        events: [],
        pending_count: 0,
        unreadable_calendars: [],
        start_at: "2030-10-14T00:00:00Z",
        end_at: "2030-12-13T00:00:00Z",
        time_zone: "UTC",
      }),
    );

    await expect(
      loadInvitationResource(
        "",
        { firebaseIdToken: "synthetic-firebase", timeZone: "UTC" },
        "owner@example.test",
      ),
    ).resolves.toMatchObject({ events: [], complete: true });

    const body = JSON.parse(String(mocks.ownerPodRequest.mock.calls[0]?.[1]?.body));
    expect(body).toEqual({ time_zone: "UTC" });
    expect(mocks.apiFetch).not.toHaveBeenCalled();
  });

  it("rejects mismatched connected account emails on private pods with 409", async () => {
    mocks.sessionUsesPrivateConnectorCustody.mockResolvedValue(true);
    mocks.ownerPodRequest.mockResolvedValue(
      jsonResponse({
        account_email: "other@example.test",
        events: [],
        pending_count: 0,
        unreadable_calendars: [],
        start_at: "2030-10-14T00:00:00Z",
        end_at: "2030-12-13T00:00:00Z",
        time_zone: "UTC",
      }),
    );

    await expect(
      loadInvitationResource(
        "",
        { firebaseIdToken: "synthetic-firebase", timeZone: "UTC" },
        "owner@example.test",
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof GoogleCalendarError &&
        !(err instanceof PrivateGoogleUnsupportedError) &&
        err.reasonCode === "calendar_connection_changed" &&
        err.status === 409,
    );
  });

  it("keeps the shared hub path for non-private accounts", async () => {
    mocks.sessionUsesPrivateConnectorCustody.mockResolvedValue(false);
    mocks.apiFetch.mockResolvedValue(
      jsonResponse({
        account_email: "shared@example.test",
        events: [
          {
            id: "shared-evt-1",
            calendar_id: "primary",
            title: "Shared Hub Sync",
            start: { dateTime: "2030-10-14T11:00:00Z" },
            end: { dateTime: "2030-10-14T11:30:00Z" },
            response_status: "needsAction",
            can_respond: true,
            conflicts: [],
          },
        ],
        pending_count: 1,
        unreadable_calendars: [],
        start_at: "2030-10-14T00:00:00Z",
        end_at: "2030-12-13T00:00:00Z",
        time_zone: "UTC",
        complete: true,
      }),
    );

    const result = await loadInvitationResource(
      "",
      {
        firebaseIdToken: "synthetic-firebase",
        timeZone: "UTC",
        selectedCalendarId: "primary",
        selectedEventId: "shared-evt-1",
      },
      "shared@example.test",
    );

    expect(mocks.apiFetch).toHaveBeenCalledTimes(1);
    expect(mocks.ownerPodRequest).not.toHaveBeenCalled();
    expect(result.events[0]?.id).toBe("shared-evt-1");
  });
});
