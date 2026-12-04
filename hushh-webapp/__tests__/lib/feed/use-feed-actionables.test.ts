import { describe, expect, it } from "vitest";
import { latestFeedSmsGrants } from "@/lib/feed/feed-sms-grants";
import { locationFeedActionables } from "@/lib/feed/location-feed-actionables";

import {
  isDebateSaveActionable,
  isActiveSmsEmergencyGrant,
  isConsentFeedActionable,
  documentDecisionErrorCopy,
  isIncomingLocationRequestActionable,
  isSmsEmergencyGrant,
} from "@/lib/feed/use-feed-actionables";
import {
  isOwnerDecidableDocumentRequest,
  ownerDocumentDecision,
} from "@/lib/consent/document-request-decision";
import type { DebateRunTask } from "@/lib/services/debate-run-manager";
import type { ConsentCenterEntry } from "@/lib/services/consent-center-service";
import type {
  OneLocationAccessRequest,
  OneLocationGrant,
} from "@/lib/one-location/types";

const ME = "user-me";
const CONTACT = "user-contact";

describe("latest SMS Feed incident", () => {
  const grant = (id: string, createdAt: string, extra: Partial<OneLocationGrant> = {}) => ({
    id, feedSmsConfirmed: true, ownerUserId: CONTACT, recipientUserId: ME, shareKind: "sos", status: "active", createdAt,
    ...extra,
  } as OneLocationGrant);

  it("selects before Clear and preserves independent senders", () => {
    const old = grant("a", "2026-11-13T08:00:00Z");
    const latest = grant("b", "2026-11-13T08:05:00Z", { status: "revoked", recipientClearedAt: "2026-11-13T08:10:00Z" });
    const other = grant("c", "2026-11-13T08:06:00Z", { ownerUserId: "other" });
    const selected = latestFeedSmsGrants([old, other, latest, old], ME);
    expect(selected.map(value => value.id).sort()).toEqual(["b", "c"]);
    expect(selected.filter(value => !value.recipientClearedAt).map(value => value.id)).toEqual(["c"]);
  });

  it("does not revive an older retained alert or replace it with an unconfirmed draft", () => {
    const old = grant("a", "2026-11-13T08:00:00Z", { feedLatestSms: false });
    const draft = grant("b", "2026-11-13T08:05:00Z", { feedSmsConfirmed: false });
    expect(latestFeedSmsGrants([old, draft], ME)).toEqual([]);
    expect(latestFeedSmsGrants([{ ...old, feedLatestSms: true }, draft], ME).map(value => value.id)).toEqual(["a"]);
    expect(latestFeedSmsGrants([{ ...old, recipientUserId: "another-owner" }], ME)).toEqual([]);
    expect(latestFeedSmsGrants([{ ...old, ownerUserId: ME }], ME)).toEqual([]);
  });
});

function documentRequest(attention: boolean | undefined): ConsentCenterEntry {
  return {
    id: "document_share_request:123e4567-e89b-42d3-a456-426614174000",
    kind: "incoming_request",
    status: "pending",
    action: "DOCUMENT_SHARE_REVIEW",
    counterpart_type: "investor",
    metadata: {
      request_source: "drive_document_share_request",
      direction: "incoming",
      ...(attention === undefined ? {} : { owner_attention_required: attention }),
    },
  };
}

describe("isConsentFeedActionable", () => {
  it("uses the current owner price floor in validation copy", () => {
    expect(documentDecisionErrorCopy("invalid_payment_amount")).toBe("Choose a price from $0.50 to $500.");
  });
  it("hides Trusted Circle automation from Needs you but preserves owner work", () => {
    expect(isConsentFeedActionable(documentRequest(false))).toBe(false);
    expect(isConsentFeedActionable(documentRequest(true))).toBe(true);
    // An older server must never hide a request it might need the owner to review.
    expect(isConsentFeedActionable(documentRequest(undefined))).toBe(true);
  });

  it("keeps outgoing Drive requests and separate connection actions out of the consent lane", () => {
    expect(
      isConsentFeedActionable({
        ...documentRequest(true),
        kind: "outgoing_request",
        metadata: { request_source: "drive_document_share_request", direction: "outgoing" },
      }),
    ).toBe(false);
    expect(isConsentFeedActionable({ ...documentRequest(true), kind: "connection_request" })).toBe(false);
  });
});

describe("isOwnerDecidableDocumentRequest", () => {
  const REQUEST_ID = "123e4567-e89b-42d3-a456-426614174000";

  function decidable(
    metadata: Record<string, unknown> = {},
    entry: Partial<ConsentCenterEntry> = {},
  ): ConsentCenterEntry {
    const base = documentRequest(true);
    return {
      ...base,
      ...entry,
      metadata: {
        ...base.metadata,
        revision: 4,
        owner_decision_available: true,
        payment_required: true,
        ...metadata,
      },
    };
  }

  it("lets the owner answer only what the server marked answerable", () => {
    expect(isOwnerDecidableDocumentRequest(decidable())).toBe(true);
    expect(ownerDocumentDecision(decidable())).toEqual({
      requestId: REQUEST_ID,
      revision: 4,
      paymentRequired: true,
    });
    expect(ownerDocumentDecision(decidable({ payment_required: false }))?.paymentRequired).toBe(false);
    // Negative controls: an older server (no flag), or one that says no.
    expect(isOwnerDecidableDocumentRequest(documentRequest(true))).toBe(false);
    expect(isOwnerDecidableDocumentRequest(decidable({ owner_decision_available: false }))).toBe(false);
    expect(isOwnerDecidableDocumentRequest(decidable({ owner_decision_available: "true" }))).toBe(false);
  });

  it("routes prepared packages to their review instead of inline approval", () => {
    expect(ownerDocumentDecision(decidable({ agent_package: true }))).toBeNull();
    expect(ownerDocumentDecision(decidable({ agent_package: false }))).not.toBeNull();
  });

  it("never offers the requester's own outgoing request", () => {
    expect(
      isOwnerDecidableDocumentRequest(
        decidable({ direction: "outgoing" }, { kind: "outgoing_request" }),
      ),
    ).toBe(false);
    expect(isOwnerDecidableDocumentRequest(decidable({ direction: "outgoing" }))).toBe(false);
    expect(isOwnerDecidableDocumentRequest(decidable({}, { kind: "outgoing_request" }))).toBe(false);
  });

  it("refuses an entry it could not decide against", () => {
    for (const revision of [undefined, null, "4", 4.5, -1]) {
      expect(isOwnerDecidableDocumentRequest(decidable({ revision }))).toBe(false);
    }
    // A Drive question, or an id that is not a request UUID, is not a document request.
    expect(
      isOwnerDecidableDocumentRequest(
        decidable({ request_source: "drive_live_query_request" }, { id: `drive_query_request:${REQUEST_ID}` }),
      ),
    ).toBe(false);
    expect(
      isOwnerDecidableDocumentRequest(decidable({}, { id: "document_share_request:not-a-uuid" })),
    ).toBe(false);
  });
});

function request(
  overrides: Partial<OneLocationAccessRequest>,
): OneLocationAccessRequest {
  return {
    id: "req-1",
    ownerUserId: CONTACT,
    requesterUserId: ME,
    status: "pending",
    ...overrides,
  };
}

describe("isIncomingLocationRequestActionable", () => {
  it("projects 100 requests into one queue without granting access, while To-do keeps individual work", () => {
    const requests = Array.from({ length: 100 }, (_, index) => request({
      id: `incoming-${index}`, ownerUserId: ME, requesterUserId: `contact-${index}`,
      requestedAt: "2026-12-04T09:41:00Z",
    }));
    const destinations: string[] = [];
    const ports = { userId: ME, requests, summary: { sharingPeopleCount: 2, publicLinkCount: 0, pendingRequestCount: 100, nextChangeAt: null },
      allPending: false, firstSeenAt: () => 0, navigate: (href: string) => { destinations.push(href); } };
    const rows = locationFeedActionables(ports);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ title: "Sharing with 2 people", liveState: true });
    expect(rows[0]?.displayTimestamp).toBeUndefined();
    expect(rows[1]?.operationKeys).toHaveLength(100);
    expect(rows[1]?.title).toBe("100 location requests");
    expect(rows[1]?.actions.map(action => action.label)).toEqual(["Review"]);
    rows[1]!.actions[0]!.run();
    expect(destinations).toEqual(["/one/location?section=approvals"]);
    const todos = locationFeedActionables({ ...ports, allPending: true });
    expect(todos).toHaveLength(100);
    expect(todos.every(row => row.todo?.source === "location" && !row.liveState)).toBe(true);
  });

  it("opens the exact single request and retires it when the authoritative summary resolves it", () => {
    const destinations: string[] = [];
    const ports = { userId: ME, requests: [request({ ownerUserId: ME, requesterUserId: CONTACT, requesterDisplayName: "Ankit", requestedDurationHours: 1 })],
      summary: { sharingPeopleCount: 0, publicLinkCount: 0, pendingRequestCount: 1, nextChangeAt: null },
      allPending: false, firstSeenAt: () => 0, navigate: (href: string) => { destinations.push(href); } };
    const row = locationFeedActionables(ports)[0]!;
    expect(row.title).toBe("Ankit wants your location · 1 hour");
    row.onSelect?.();
    expect(destinations).toEqual(["/one/location?requestId=req-1"]);
    expect(locationFeedActionables({ ...ports, summary: { ...ports.summary, pendingRequestCount: 0 } })).toEqual([]);
  });
  it("does NOT surface a request the viewer sent (outgoing) — the reported self-card bug", () => {
    // Viewer asked to see CONTACT's location: owner=contact, requester=me.
    expect(
      isIncomingLocationRequestActionable(
        request({ ownerUserId: CONTACT, requesterUserId: ME }),
        ME,
      ),
    ).toBe(false);
  });

  it("surfaces a genuine incoming request the viewer owns", () => {
    expect(
      isIncomingLocationRequestActionable(
        request({ ownerUserId: ME, requesterUserId: CONTACT }),
        ME,
      ),
    ).toBe(true);
  });

  it("does NOT surface a self-request where sender equals recipient", () => {
    expect(
      isIncomingLocationRequestActionable(
        request({ ownerUserId: ME, requesterUserId: ME }),
        ME,
      ),
    ).toBe(false);
  });

  it("does NOT surface a non-pending incoming request", () => {
    expect(
      isIncomingLocationRequestActionable(
        request({
          ownerUserId: ME,
          requesterUserId: CONTACT,
          status: "approved",
        }),
        ME,
      ),
    ).toBe(false);
  });

  it("does NOT surface a pending request owned by someone else", () => {
    expect(
      isIncomingLocationRequestActionable(
        request({ ownerUserId: "user-other", requesterUserId: CONTACT }),
        ME,
      ),
    ).toBe(false);
  });
});

function grant(overrides: Partial<OneLocationGrant>): OneLocationGrant {
  return {
    id: "grant-1",
    feedSmsConfirmed: true,
    ownerUserId: CONTACT,
    recipientUserId: ME,
    recipientKeyId: "key-1",
    status: "active",
    consentScope: "cap.location.live",
    capabilityScopes: ["cap.location.live"],
    durationHours: 1,
    shareKind: "sos",
    ...overrides,
  };
}

describe("isActiveSmsEmergencyGrant", () => {
  it("surfaces a live SOS share as an emergency alert", () => {
    expect(isActiveSmsEmergencyGrant(grant({ shareKind: "sos" }))).toBe(true);
  });

  it("does NOT surface a plain (non-SOS) share", () => {
    expect(isActiveSmsEmergencyGrant(grant({ shareKind: "share" }))).toBe(false);
  });

  it("does NOT surface a friendly check-in", () => {
    expect(isActiveSmsEmergencyGrant(grant({ shareKind: "check_in" }))).toBe(
      false,
    );
  });

  it("does NOT surface an expired or revoked SOS share", () => {
    expect(
      isActiveSmsEmergencyGrant(grant({ shareKind: "sos", status: "expired" })),
    ).toBe(false);
    expect(
      isActiveSmsEmergencyGrant(grant({ shareKind: "sos", status: "revoked" })),
    ).toBe(false);
  });
});

describe("isSmsEmergencyGrant", () => {
  it("surfaces an SOS share regardless of status, so a revoke stays visible", () => {
    expect(isSmsEmergencyGrant(grant({ shareKind: "sos", status: "active" }))).toBe(
      true,
    );
    expect(isSmsEmergencyGrant(grant({ shareKind: "sos", status: "revoked" }))).toBe(
      true,
    );
    expect(isSmsEmergencyGrant(grant({ shareKind: "sos", status: "expired" }))).toBe(
      true,
    );
  });

  it("does NOT surface a non-SOS share", () => {
    expect(isSmsEmergencyGrant(grant({ shareKind: "share" }))).toBe(false);
    expect(isSmsEmergencyGrant(grant({ shareKind: "check_in" }))).toBe(false);
  });
});

function debateTask(
  overrides: Partial<DebateRunTask> = {},
): DebateRunTask {
  return {
    runId: "run-1",
    userId: ME,
    debateSessionId: "session-1",
    ticker: "AAPL",
    status: "running",
    startedAt: "2026-08-31T00:00:00Z",
    completedAt: null,
    updatedAt: "2026-08-31T00:00:00Z",
    latestCursor: 0,
    streamState: "connected",
    streamMessage: null,
    persistenceState: "none",
    persistenceError: null,
    dismissedAt: null,
    finalDecision: null,
    ...overrides,
  };
}

describe("isDebateSaveActionable", () => {
  it("keeps only needed analysis save recovery in the action lane", () => {
    expect(isDebateSaveActionable(debateTask())).toBe(false);
    expect(isDebateSaveActionable(debateTask({ status: "canceled", persistenceState: "failed" }))).toBe(false);
    expect(isDebateSaveActionable(debateTask({ status: "completed", persistenceState: "saved" }))).toBe(false);
    expect(isDebateSaveActionable(debateTask({ status: "completed", persistenceState: "failed" }))).toBe(true);
  });

  it("keeps raw persistence diagnostics out of the retained task", () => {
    const task = debateTask({
      status: "completed",
      persistenceState: "failed",
      persistenceError: "Analysis is ready, but could not be saved to history.",
    });

    expect(task.persistenceError).toBe(
      "Analysis is ready, but could not be saved to history.",
    );
    expect(task.persistenceError).not.toContain("422");
    expect(task.persistenceError).not.toContain("json_paths");
  });
});
