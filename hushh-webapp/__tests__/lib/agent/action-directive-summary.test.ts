import { describe, expect, it } from "vitest";

import {
  coreFileReplacement,
  describeDirectiveForOwner,
  nativeActionReview,
  reconcileUnverifiedActionMessage,
  resolveAdvisorReviewCreateFields,
  resolveConnectNavigationProposal,
  resolveConnectSendRequestProposal,
  formatStandardDurationHours,
  formatStandardDurationSeconds,
  names,
  REQUEST_DURATION_OPTIONS,
  requestDurationLabel,
} from "@/lib/agent/action-directive-summary";
import { proposalDurationLabel } from "@/lib/agent/scope-proposal";
import { formatConsentDuration } from "@/lib/consent/consent-owner-copy";

/**
 * Words the owner must never read on a confirmation card. They are the
 * plumbing vocabulary the model and the ledger use, and each one on a card
 * turns "do you agree to this?" into "do you understand our internals?".
 */
const BANNED_OWNER_WORDS = [
  "scope",
  "lifecycle",
  "connector",
  "domain",
  "field",
  "attribute",
  "path",
  "handle",
  "pkm",
  "manifest",
  "schema",
  "export",
  "token",
];

function expectOwnerSafe(sentence: string): void {
  const lowered = sentence.toLowerCase();
  for (const word of BANNED_OWNER_WORDS) {
    expect(lowered, `"${sentence}" leaks "${word}"`).not.toContain(word);
  }
  expect(sentence).not.toContain(String.fromCharCode(0x2014));
}

describe("names", () => {
  it("joins the way a person would say it", () => {
    expect(names(["Address"])).toBe("Address");
    expect(names(["Address", "Phone"])).toBe("Address and Phone");
    expect(names(["Address", "Phone", "Email"])).toBe("Address, Phone and Email");
  });

  it("drops blanks and keeps the sentence parsable when nothing is named", () => {
    expect(names(["", "  ", "Phone", null])).toBe("Phone");
    expect(names([])).toBe("what you asked for");
    expect(names(undefined)).toBe("what you asked for");
    expect(names("Phone")).toBe("what you asked for");
  });
});

describe("requestDurationLabel", () => {
  it("names the four standard durations", () => {
    expect(requestDurationLabel(24)).toBe("1 day");
    expect(requestDurationLabel(72)).toBe("3 days");
    expect(requestDurationLabel(168)).toBe("7 days");
    expect(requestDurationLabel(720)).toBe("30 days");
  });

  it("falls back to hours for anything else", () => {
    expect(requestDurationLabel(36)).toBe("36 hours");
    expect(requestDurationLabel(1)).toBe("1 hour");
  });

  // Regression (localhost run 2026-09-28): the ask card said "7 days" while
  // the living card and the owner's sheet said "1 week" for the same request.
  it("is the one wording: ask card, living card, owner sheet and server agree", () => {
    // consent-protocol/api/routes/one/agent_chat.py builds history labels as
    // whole days when the hours divide into days, else hours.
    const serverLabel = (hours: number) => hours % 24 === 0
      ? `${hours / 24} ${hours / 24 === 1 ? "day" : "days"}`
      : `${hours} ${hours === 1 ? "hour" : "hours"}`;
    for (const option of REQUEST_DURATION_OPTIONS) {
      expect(option.label).toBe(serverLabel(option.hours));
      expect(proposalDurationLabel(option.hours)).toBe(option.label);
      expect(formatConsentDuration(option.hours)).toBe(option.label);
      expect(requestDurationLabel(option.hours)).toBe(option.label);
    }
    expect(REQUEST_DURATION_OPTIONS.map((option) => option.label)).not.toContain("1 week");
  });
});

describe("formatStandardDurationHours and formatStandardDurationSeconds", () => {
  it("breaks durations into standard days, hours, and minutes without raw large hour totals", () => {
    expect(formatStandardDurationHours(24)).toBe("1 day");
    expect(formatStandardDurationHours(72)).toBe("3 days");
    expect(formatStandardDurationHours(168)).toBe("7 days");
    expect(formatStandardDurationHours(720)).toBe("30 days");
    expect(formatStandardDurationHours(36)).toBe("1 day 12 hours");
    expect(formatStandardDurationHours(25)).toBe("1 day 1 hour");
    expect(formatStandardDurationHours(12)).toBe("12 hours");
    expect(formatStandardDurationHours(1)).toBe("1 hour");
    expect(formatStandardDurationHours(0.5)).toBe("30 minutes");
    expect(formatStandardDurationSeconds(604800)).toBe("7 days");
    expect(formatStandardDurationSeconds(86400)).toBe("1 day");
  });
});

describe("describeDirectiveForOwner", () => {
  it("describes an information request with the person, the things and the duration", () => {
    const sentence = describeDirectiveForOwner(
      "consent.request",
      "Ask for information",
      {
        personRef: "person_123",
        displayName: "Sharu",
        scopeRefs: ["finance.income", "finance.assets"],
        labels: ["Income", "Assets"],
        purpose: "Planning our shared budget",
        durationHours: 168,
      },
    );
    expect(sentence).toBe("Ask Sharu for Income and Assets for 7 days.");
    expectOwnerSafe(sentence);
  });

  it("reads a string duration and defaults a missing one to a week", () => {
    expect(
      describeDirectiveForOwner("consent.request", "Ask", {
        displayName: "Sharu",
        labels: ["Income"],
        durationHours: "24",
      }),
    ).toBe("Ask Sharu for Income for 1 day.");
    expect(
      describeDirectiveForOwner("consent.request", "Ask", {
        displayName: "Sharu",
        labels: ["Income"],
      }),
    ).toBe("Ask Sharu for Income for 7 days.");
  });

  it("names nothing it does not know when the request slots did not resolve", () => {
    // A start-phase event and a frontend-staged directive carry no resolved
    // slots; asserting a recipient or a duration then would be a guess.
    const sentence = describeDirectiveForOwner("consent.request", "Ask", {});
    expect(sentence).toBe("Send the information request One set up.");
    expect(sentence).not.toContain("them");
    expect(sentence).not.toContain("week");
    expectOwnerSafe(sentence);
  });

  it("keeps a half-resolved request parsable", () => {
    expect(
      describeDirectiveForOwner("consent.request", "Ask", { displayName: "Sharu" }),
    ).toBe("Ask Sharu for what you asked for, for 7 days.");
    expect(
      describeDirectiveForOwner("consent.request", "Ask", { labels: ["Income"] }),
    ).toBe("Ask them for Income for 7 days.");
  });

  it("describes a deny", () => {
    const sentence = describeDirectiveForOwner("consent.deny", "Decline", {
      requestId: "req_abc",
    });
    expect(sentence).toBe("Decline this request.");
    expectOwnerSafe(sentence);
  });

  it("describes a revoke by holder and label, never by identifier", () => {
    const sentence = describeDirectiveForOwner("consent.revoke", "Stop sharing", {
      scope: "finance.income",
      requestId: "req_abc",
      label: "Income",
      holderLabel: "Sharu",
    });
    expect(sentence).toBe("End Sharu's access to Income.");
    expect(sentence).not.toContain("finance.income");
    expect(sentence).not.toContain("req_abc");
    expectOwnerSafe(sentence);
  });

  it("keeps a revoke honest when the holder is unknown", () => {
    const sentence = describeDirectiveForOwner("consent.revoke", "Stop sharing", {
      label: "Income",
    });
    expect(sentence).toBe("End access to Income.");
    expectOwnerSafe(sentence);
  });

  it("describes withdrawing a sent request", () => {
    const sentence = describeDirectiveForOwner(
      "consent.cancel_request",
      "Withdraw",
      { bundleId: "bundle_1", displayName: "Sharu" },
    );
    expect(sentence).toBe("Withdraw your request to Sharu.");
    expect(sentence).not.toContain("bundle_1");
    expectOwnerSafe(sentence);
    expect(
      describeDirectiveForOwner("consent.cancel_request", "Withdraw", {}),
    ).toBe("Withdraw your request.");
  });

  it("promises a pause only for a directive that owes a confirmation", () => {
    const sentence = describeDirectiveForOwner(
      "calendar.create_event",
      "Add a calendar event",
      { title: "Study" },
      { requiresConfirmation: true },
    );
    expect(sentence).toBe(
      "One is ready to add a calendar event. Nothing runs until you confirm.",
    );
    expectOwnerSafe(sentence);
  });

  it("makes no promise for a directive that runs directly", () => {
    // Most gateway actions run at once and this sentence shows while they do,
    // so "nothing runs until you confirm" would be false the moment it appeared.
    expect(
      describeDirectiveForOwner("route.connect", "Open Connect", {}, {
        requiresConfirmation: false,
      }),
    ).toBe("One is ready to open Connect.");
    expect(describeDirectiveForOwner("route.connect", "Open Connect", {})).toBe(
      "One is ready to open Connect.",
    );
  });

  it("keeps an acronym label intact and survives an empty label", () => {
    expect(
      describeDirectiveForOwner("x.y", "PDF summary", {}, { requiresConfirmation: true }),
    ).toBe("One is ready to PDF summary. Nothing runs until you confirm.");
    expect(
      describeDirectiveForOwner(null, "   ", null, { requiresConfirmation: true }),
    ).toBe("One is ready to continue. Nothing runs until you confirm.");
  });

  it("never leaks plumbing vocabulary from any branch", () => {
    const sentences = [
      describeDirectiveForOwner("consent.request", "Ask", {
        displayName: "Sharu",
        labels: ["Income", "Assets", "Address"],
        durationHours: 720,
      }),
      describeDirectiveForOwner("consent.deny", "Decline", {}),
      describeDirectiveForOwner("consent.revoke", "Stop", {}),
      describeDirectiveForOwner("consent.cancel_request", "Withdraw", {}),
      describeDirectiveForOwner("consent.request", "Ask", {}),
      describeDirectiveForOwner("other.action", "Send a note", {}),
      describeDirectiveForOwner("other.action", "Send a note", {}, {
        requiresConfirmation: true,
      }),
      describeDirectiveForOwner(
        "advisor_reviews.create",
        "Send enquiry",
        {
          advisorCrd: "6543210",
          advisorName: "Maya Patel, CFA",
          actionKind: "consultation_booking",
          message: "Review losing holdings.",
        },
        { requiresConfirmation: true },
      ),
    ];
    for (const sentence of sentences) expectOwnerSafe(sentence);
  });
});

describe("native action review", () => {
  it("reviews the resolved recipient and exact text before sending a message", () => {
    const clientMessageId = "11111111-1111-4111-8111-111111111111";
    expect(nativeActionReview("messages.send_direct", {
      recipientPersonRef: " person-123 ", recipientName: " Alex ", body: " Hello Alex ", clientMessageId,
    })).toEqual({ summary: "Send a message to Alex?", details: [{ label: "Message", value: "Hello Alex" }] });
    for (const value of [null, "", "  ", [], {}]) {
      expect(nativeActionReview("messages.send_direct", { recipientPersonRef: value, recipientName: "Alex", body: "Hello", clientMessageId })).toBeNull();
      expect(nativeActionReview("messages.send_direct", { recipientPersonRef: "person-123", recipientName: value, body: "Hello", clientMessageId })).toBeNull();
      expect(nativeActionReview("messages.send_direct", { recipientPersonRef: "person-123", recipientName: "Alex", body: value, clientMessageId })).toBeNull();
      expect(nativeActionReview("messages.send_direct", { recipientPersonRef: "person-123", recipientName: "Alex", body: "Hello", clientMessageId: value })).toBeNull();
    }
  });
  it("uses the exact replacement for both preview and execution", () => {
    const markdown = "One\n  Two  ";
    const slots = { file_name: "style.md", content_or_patch: markdown, summary: "Other text" };
    expect(coreFileReplacement(slots)).toEqual({ fileName: "style.md", markdown });
    expect(nativeActionReview("core_files.apply_edit", slots)?.details)
      .toEqual([{ label: "New text", value: markdown }]);
  });

  it("keeps advisor_reviews.create owner-safe and aligns preview and execution fields", () => {
    const slots = {
      advisor_crd: "6543210",
      advisor_name: "Maya Patel, CFA",
      advisor_person_ref: "person-ria-1",
      action_kind: "consultation_booking",
      preferred_slot: "Thu 2:00 PM PT",
      message_text: "Review concentrated tech holdings.",
    };
    const resolved = resolveAdvisorReviewCreateFields(slots);
    expect(resolved.advisorCrd).toBe("6543210");
    expect(resolved.advisorPersonRef).toBe("person-ria-1");
    expect(resolved.outboundMessage).toBe(
      "Review concentrated tech holdings.\n\nPreferred time: Thu 2:00 PM PT",
    );
    const review = nativeActionReview("advisor_reviews.create", slots);
    expect(review).not.toBeNull();
    expectOwnerSafe(review!.summary);
    for (const detail of review!.details) {
      expectOwnerSafe(detail.label);
      expectOwnerSafe(detail.value);
    }
  });

  it("does not turn an unbound effect or malformed proposal into a confirmation button", () => {
    expect(nativeActionReview("messages.send_direct", { recipientName: "Alex", body: "Hello" })).toBeNull();
    expect(nativeActionReview("chat.clear_main", {})).toBeNull();
    expect(nativeActionReview("preferences.set_theme", { theme: ["dark"] })).toBeNull();
    for (const contentOrPatch of [null, [], "  ", { hidden: "text" }]) {
      expect(nativeActionReview("core_files.apply_edit", { fileName: "style.md", contentOrPatch })).toBeNull();
    }
  });

  it("returns valid owner-safe reviews for route.one_connect and Connect navigation aliases", () => {
    for (const actionId of [
      "route.one_connect",
      "route.connect",
      "connect.open_people",
      "connect.open_connections",
      "connect.explore_network",
      "connect.open_nearby",
      "connect.search_people",
    ]) {
      const review = nativeActionReview(actionId, {});
      expect(review, `${actionId} should produce a review`).not.toBeNull();
      expectOwnerSafe(review!.summary);
      for (const detail of review!.details) {
        expectOwnerSafe(detail.label);
        expectOwnerSafe(detail.value);
      }
      const nav = resolveConnectNavigationProposal(actionId, {});
      expect(nav).not.toBeNull();
      expect(nav!.href.startsWith("/one/connect")).toBe(true);
    }

    const searchReview = nativeActionReview("route.one_connect", { query: "Priya Singh" });
    expect(searchReview).toEqual({
      summary: "Open Connect to search for Priya Singh?",
      details: [{ label: "Search", value: "Priya Singh" }],
    });
    expect(resolveConnectNavigationProposal("route.one_connect", { query: "Priya Singh" })?.href)
      .toBe("/one/connect?tab=all&q=Priya+Singh");
  });

  it("returns valid owner-safe reviews for connect.send_request and rejects malformed slots", () => {
    const byName = nativeActionReview("connect.send_request", { person: "Priya Singh" });
    expect(byName).toEqual({
      summary: "Send a connection request to Priya Singh?",
      details: [{ label: "Person", value: "Priya Singh" }],
    });
    expectOwnerSafe(byName!.summary);

    const withNote = nativeActionReview("connect.send_request", {
      person: "Alice and Bob",
      message: "Great meeting you today",
    });
    expect(withNote).toEqual({
      summary: "Send a connection request to Alice and Bob?",
      details: [
        { label: "Person", value: "Alice and Bob" },
        { label: "Note", value: "Great meeting you today" },
      ],
    });
    expectOwnerSafe(withNote!.summary);

    const byIdOnly = nativeActionReview("connect.send_request", { userId: "usr_abc123" });
    expect(byIdOnly).toEqual({
      summary: "Send this connection request?",
      details: [],
    });
    expect(byIdOnly!.summary).not.toContain("usr_abc123");
    expect(resolveConnectSendRequestProposal({ userId: "usr_abc123" })?.userId).toBe("usr_abc123");

    expect(describeDirectiveForOwner("connect.send_request", "Send a connection request", { person: "Priya" }))
      .toBe("Send a connection request to Priya.");
    expect(describeDirectiveForOwner("connect.send_request", "Send a connection request", {}))
      .toBe("Send the connection request One set up.");

    for (const invalid of [
      {},
      { person: "   " },
      { userId: "" },
      { userId: " usr_1 " },
      { userId: 123 },
      { person: "x".repeat(201) },
      { userId: "u".repeat(257) },
    ]) {
      expect(nativeActionReview("connect.send_request", invalid)).toBeNull();
    }
  });

  it("scrubs streamed prose claiming an absent button or card when client verification fails", () => {
    const error = "I couldn’t verify the details for this action. I didn’t run it.";

    const replaced = reconcileUnverifiedActionMessage(
      "I added an Open Connect button below. Tap the Open Connect button to continue.",
      error,
      "Open Connect",
    );
    expect(replaced).not.toContain("I added an Open Connect button below");
    expect(replaced).not.toContain("Tap the Open Connect button");
    expect(replaced).toContain("verify the details");
    expect(replaced).toContain("didn’t show a button or run it");

    const partial = reconcileUnverifiedActionMessage(
      "Priya is in your Connect directory. Tap the button below to send a request.",
      error,
      "Send a connection request",
    );
    expect(partial).toContain("Priya is in your Connect directory.");
    expect(partial).not.toContain("Tap the button below");
    expect(partial).toContain("verify the details");

    const plain = reconcileUnverifiedActionMessage("Here is what I found.", error, "Open Connect");
    expect(plain).toBe(`Here is what I found.\n\n${error}`);
  });
});
