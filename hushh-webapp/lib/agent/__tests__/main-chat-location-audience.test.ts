import { beforeEach, expect, it, vi } from "vitest";
import { resolveMainLocationChoices } from "../main-chat-location";

const directory = vi.hoisted(() => ({
  listRecipientsPage: vi.fn(),
  listCircles: vi.fn(),
  listCircleMembersPage: vi.fn(),
  getNearbyPresence: vi.fn(),
}));
vi.mock("@/lib/one-location/service", () => ({ OneLocationService: directory }));

function resolve(people: string[], circles: string[] = []) {
  return resolveMainLocationChoices({
    ownerId: "me", token: "token", loadState: vi.fn(),
    proposal: { id: "chat-turn", action: "share_live", people, circles },
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  directory.listCircles.mockResolvedValue([{ id: "family", name: "Family", role: "owner" }]);
  directory.listRecipientsPage.mockResolvedValue({ items: [], hasMore: false });
});

it("resolves a bare Circle name and an explicitly qualified Circle without guessing a connection", async () => {
  const target = { label: "Family", circleId: "family", detail: "Circle" };
  expect(await resolve(["Family"])).toEqual([{ label: "Family", targets: [target], requiresSelection: false, exactMatch: true }]);
  expect(await resolve([], ["Family Circle"])).toEqual([{ label: "Family Circle", targets: [target], requiresSelection: false, exactMatch: true }]);
  expect(directory.listRecipientsPage).toHaveBeenCalledTimes(1);
});

it("asks which audience was intended when a Circle and a connection share a name", async () => {
  directory.listRecipientsPage.mockResolvedValue({ items: [
    { userId: "person", displayName: "Family Adams", maskedPhone: "••1234" },
  ], hasMore: false });
  const [choice] = await resolve(["Family"]);
  expect(choice).toEqual({ label: "Family", requiresSelection: true, exactMatch: false, targets: [
    { label: "Family Adams", personUserId: "person", detail: "Connection · ••1234" },
    { label: "Family", circleId: "family", detail: "Circle" },
  ] });
});

it("uses a unique first name for review only when the directory search is complete", async () => {
  const items = [{ userId: "person", displayName: "Kushal Trivedi" }];
  directory.listRecipientsPage.mockResolvedValueOnce({ items, hasMore: false }).mockResolvedValueOnce({ items, hasMore: true });
  expect((await resolve(["Kushal"]))[0]).toMatchObject({ requiresSelection: false, exactMatch: false, targets: [{ label: "Kushal Trivedi" }] });
  expect((await resolve(["Kushal"]))[0]).toMatchObject({ requiresSelection: true, exactMatch: false });
});

it("recognizes either stored Circle name and asks when the qualified spelling could mean both", async () => {
  const nm = { id: "nm", name: "NM", role: "owner" };
  const full = { ...nm, id: "nm-circle", name: "NM Circle" };
  for (const circle of [nm, full]) {
    directory.listCircles.mockResolvedValueOnce([circle]);
    expect((await resolve([], ["NM circle"]))[0]).toMatchObject({
      requiresSelection: false, exactMatch: true, targets: [{ label: circle.name, circleId: circle.id }],
    });
  }
  directory.listCircles.mockResolvedValueOnce([nm, full]);
  expect((await resolve([], ["NM circle"]))[0]).toMatchObject({ requiresSelection: true, exactMatch: false,
    targets: [{ circleId: nm.id }, { circleId: full.id }] });
});

it("uses recognizable members for identically named Circles and withholds options if they still look identical", async () => {
  const nm = { id: "first", name: "NM", role: "owner", memberCount: 2 };
  directory.listCircles.mockResolvedValue([nm, { ...nm, id: "second" }]);
  const page = (displayName: string) => ({ items: [{ userId: "member", displayName }], hasMore: false });
  directory.listCircleMembersPage.mockResolvedValueOnce(page("Maya")).mockResolvedValueOnce(page("Ravi"));
  expect((await resolve([], ["NM"]))[0]).toMatchObject({ requiresSelection: true, exactMatch: false,
    targets: [{ detail: expect.stringContaining("includes Maya") }, { detail: expect.stringContaining("includes Ravi") }] });
  directory.listCircleMembersPage.mockResolvedValue(page("Maya"));
  expect((await resolve([], ["NM"]))[0]).toMatchObject({ requiresSelection: true, exactMatch: false,
    targets: [], unavailableReason: expect.stringContaining("Which connection or differently named Circle") });
});

it("F33: list_shares includes active live shares, unexpired temporary public links, and active nearby check-in", async () => {
  const future = new Date(Date.now() + 3_600_000).toISOString();
  const past = new Date(Date.now() - 3_600_000).toISOString();
  directory.getNearbyPresence.mockResolvedValueOnce({
    presence: {
      id: "presence-1",
      status: "active",
      audience: "all_opted_in",
      radiusMeters: 250,
      allowConnectionRequests: true,
      consentVersion: "v1",
      checkedInAt: new Date().toISOString(),
      expiresAt: future,
      placeLabel: "Blue Bottle Coffee",
    },
    attendees: [],
  });
  const loadState = vi.fn(async () => ({
    recipients: [],
    ownerGrants: [
      {
        id: "grant-live",
        ownerUserId: "me",
        recipientUserId: "priya",
        recipientDisplayName: "Priya",
        recipientKeyId: "k1",
        status: "active",
        consentScope: "location",
        capabilityScopes: [],
        durationHours: 1,
        expiresAt: future,
      },
    ],
    receivedGrants: [],
    requests: [],
    referrals: [],
    publicInvites: [
      {
        id: "pub-active",
        ownerUserId: "me",
        status: "active",
        durationHours: 1,
        expiresAt: future,
      },
      {
        id: "pub-expired",
        ownerUserId: "me",
        status: "active",
        durationHours: 1,
        expiresAt: past,
      },
      {
        id: "pub-revoked",
        ownerUserId: "me",
        status: "revoked",
        durationHours: 1,
        expiresAt: future,
      },
    ],
    publicInviteSubmissions: [],
    capabilityScopes: [],
  }));
  const [choice] = await resolveMainLocationChoices({
    ownerId: "me",
    token: "token",
    loadState,
    proposal: { id: "who-can-see", action: "list_shares", direction: "outgoing" },
  });
  expect(choice?.targets).toHaveLength(3);
  expect(choice?.targets[0]).toMatchObject({ label: "Priya", grantId: "grant-live" });
  expect(choice?.targets[1]).toMatchObject({
    label: "Temporary public link",
    publicInviteId: "pub-active",
  });
  expect(choice?.targets[2]).toMatchObject({
    label: "Nearby check-in (Blue Bottle Coffee)",
    nearbyCheckInId: "presence-1",
  });
});

it("P0 #9: resolves private Family circle first, asks privately when empty or missing, and excludes non-shareable system circles", async () => {
  // Empty Family circle (only owner, memberCount=1) returns emptyCircle + private guidance.
  directory.listCircles.mockResolvedValueOnce([
    { id: "fam-empty", name: "Family", kind: "family", role: "owner", memberCount: 1 },
  ]);
  const [emptyChoice] = await resolve([], ["Family"]);
  expect(emptyChoice).toMatchObject({
    label: "Family",
    targets: [],
    requiresSelection: true,
    emptyCircle: { id: "fam-empty", name: "Family" },
    unavailableReason: expect.stringMatching(/doesn’t have any other members yet/i),
  });
  expect(emptyChoice?.unavailableReason).not.toMatch(/public link/i);

  // Shareable kind="family" circle with custom name resolves privately when owner says "Share with family".
  directory.listCircles.mockResolvedValueOnce([
    { id: "fam-custom", name: "Home Crew", kind: "family", role: "owner", memberCount: 3 },
  ]);
  const [kindChoice] = await resolve([], ["Family"]);
  expect(kindChoice).toMatchObject({
    label: "Family",
    requiresSelection: true,
    targets: [{ label: "Home Crew", circleId: "fam-custom", memberCount: 3 }],
  });

  // Foreign system circle named Family is excluded by isShareableLocationCircle.
  directory.listCircles.mockResolvedValueOnce([
    { id: "foreign-sms", name: "Family", isSystem: true, systemKind: "sms", role: "member", memberCount: 4 },
  ]);
  const [missingChoice] = await resolve([], ["Family"]);
  expect(missingChoice).toMatchObject({
    targets: [],
    unavailableReason: expect.stringMatching(/don’t have a Circle named Family/i),
  });
  expect(missingChoice?.unavailableReason).not.toMatch(/public link/i);
});
