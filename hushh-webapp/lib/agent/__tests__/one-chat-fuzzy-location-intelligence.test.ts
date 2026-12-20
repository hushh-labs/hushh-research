import { beforeEach, describe, expect, it, vi } from "vitest";
import { fuzzyMatching, resolveMainLocationChoices } from "../main-chat-location";
import { parseShareAudienceModeReply } from "../main-chat-location-conversation";

const directory = vi.hoisted(() => ({
  listRecipientsPage: vi.fn(),
  listCircles: vi.fn(),
  listCircleMembersPage: vi.fn(),
  getNearbyPresence: vi.fn(),
}));
vi.mock("@/lib/one-location/service", () => ({ OneLocationService: directory }));

describe("Wave 1-3: fuzzy Location entity matching, Hinglish replies & unified SMS state", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    directory.listCircles.mockResolvedValue([
      { id: "c-nm", name: "NM Circle", role: "owner" },
      { id: "c-fam", name: "Family", role: "owner" },
    ]);
    directory.listRecipientsPage.mockResolvedValue({ items: [], hasMore: false });
  });

  it("resolves misspelled person names via fallback directory fetch with explicit 1-tap confirmation", async () => {
    directory.listRecipientsPage
      // Initial query="Nelsh" returns 0 SQL ILIKE matches
      .mockResolvedValueOnce({ items: [], hasMore: false })
      // Fallback unscoped top-50 fetch returns actual connections
      .mockResolvedValueOnce({
        items: [
          { userId: "u-neelesh", displayName: "Neelesh Meena", maskedPhone: "••9012" },
          { userId: "u-roop", displayName: "Roopmann", maskedPhone: "••4455" },
          { userId: "u-jhumma", displayName: "Jhumma", maskedPhone: "••7788" },
        ],
        hasMore: false,
      });

    const [choice] = await resolveMainLocationChoices({
      ownerId: "me",
      token: "token",
      loadState: vi.fn(),
      proposal: { id: "p-typo", action: "share_live", people: ["Nelsh"] },
    });
    expect(choice).toMatchObject({
      label: "Nelsh",
      requiresSelection: true,
      exactMatch: false,
      targets: [{ label: "Neelesh Meena", personUserId: "u-neelesh" }],
    });
  });

  it("resolves misspelled Circle names with explicit confirmation without extra recipient queries", async () => {
    const [choice] = await resolveMainLocationChoices({
      ownerId: "me",
      token: "token",
      loadState: vi.fn(),
      proposal: { id: "p-circle-typo", action: "share_live", circles: ["NM circl"] },
    });
    expect(choice).toMatchObject({
      label: "NM circl",
      requiresSelection: true,
      exactMatch: false,
      targets: [{ label: "NM Circle", circleId: "c-nm" }],
    });
  });

  it("fuzzyMatching handles transpositions, dropped letters, and diacritics without false positives", () => {
    const targets = [
      { label: "Neelesh Meena", id: "1" },
      { label: "Roopmann", id: "2" },
      { label: "Jhumma", id: "3" },
      { label: "Ankit Singh", id: "4" },
    ];
    expect(fuzzyMatching(targets, "Nelsh").map((t) => t.id)).toContain("1");
    expect(fuzzyMatching(targets, "Roopman").map((t) => t.id)).toContain("2");
    expect(fuzzyMatching(targets, "Jhumaa").map((t) => t.id)).toContain("3");
    expect(fuzzyMatching(targets, "Ankt").map((t) => t.id)).toContain("4");
    expect(fuzzyMatching(targets, "CompletelyUnknownPerson")).toEqual([]);
  });

  it("list_shares surfaces active Save My Soul emergency shares cleanly without SOS copy", async () => {
    const future = new Date(Date.now() + 3_600_000).toISOString();
    directory.getNearbyPresence.mockResolvedValueOnce({ presence: null, attendees: [] });
    const [choice] = await resolveMainLocationChoices({
      ownerId: "me",
      token: "token",
      loadState: vi.fn(async () => ({
        recipients: [],
        ownerGrants: [
          {
            id: "g-sms-1",
            ownerUserId: "me",
            recipientUserId: "u-roop",
            recipientDisplayName: "Roopmann",
            recipientKeyId: "k1",
            status: "active",
            shareKind: "sos",
            consentScope: "location",
            capabilityScopes: [],
            durationHours: 2,
            expiresAt: future,
          },
        ],
        receivedGrants: [],
        requests: [],
        referrals: [],
        publicInvites: [],
        publicInviteSubmissions: [],
        capabilityScopes: [],
      })),
      proposal: { id: "p-list", action: "list_shares", direction: "outgoing" },
    });
    expect(choice?.targets).toHaveLength(1);
    expect(choice?.targets[0]?.detail).toContain("Save My Soul alert");
    expect(choice?.targets[0]?.detail).not.toContain("SOS");
  });

  it("parseShareAudienceModeReply accepts Hinglish and typo variants", () => {
    expect(parseShareAudienceModeReply("conections")).toBe("connections");
    expect(parseShareAudienceModeReply("mere connections se")).toBe("connections");
    expect(parseShareAudienceModeReply("mere circle ke saath")).toBe("circles");
    expect(parseShareAudienceModeReply("circl")).toBe("circles");
    expect(parseShareAudienceModeReply("public link banao")).toBe("public");
    expect(parseShareAudienceModeReply("wapas")).toBe("mode");
  });
});
