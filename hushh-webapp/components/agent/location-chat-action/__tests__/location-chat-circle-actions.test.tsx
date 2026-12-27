// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { LocationChatActionModel } from "@/components/agent/location-chat-action/location-chat-action-card";
import { LocationChatE2eActions } from "@/components/agent/location-chat-action/location-chat-e2e-actions";
import { InviteToCircleFlow } from "@/components/location/circles/invite-to-circle-flow";
import { formatCircleSkipReason } from "@/lib/one-location/circle-invite-contract";
import { OneLocationService } from "@/lib/one-location/service";
import type { OneLocationCircleSummary, OneLocationRecipient } from "@/lib/one-location/types";

vi.mock("sonner", () => ({
  toast: {
    error: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
  },
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), back: vi.fn() }),
  usePathname: () => "/one/location",
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ userId: "owner-1", loading: false }),
}));

vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => ({ vaultOwnerToken: "tok-1" }),
}));

vi.mock("@/lib/voice/voice-surface-metadata", () => ({
  usePublishVoiceSurfaceMetadata: vi.fn(),
}));

vi.mock("@/components/agent/location-chat-action/location-chat-action-card", () => ({
  LocationChatActionCard: ({
    model,
    busy,
    onConfirm,
    onDismiss,
    onRecover,
  }: {
    model: LocationChatActionModel;
    busy?: boolean;
    onConfirm?: (input: Record<string, never>, event: { nativeEvent: { isTrusted: boolean } }) => void;
    onDismiss?: () => void;
    onRecover?: (actionId: string) => void;
  }) => (
    <div data-testid="location-chat-action-card">
      <h3>{model.title}</h3>
      {model.facts?.length ? (
        <dl>
          {model.facts.map((fact) => (
            <div key={`${fact.label}:${fact.value}`}>
              <dt>{fact.label}</dt>
              <dd>{fact.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {model.description ? <p>{model.description}</p> : null}
      {"status" in model && model.status ? <p>{model.status}</p> : null}
      {model.error ? <p role="alert">{model.error}</p> : null}
      {onDismiss ? <button type="button" onClick={onDismiss}>Not now</button> : null}
      {model.phase === "recovery"
        ? model.actions?.map((action) => (
            <button key={action.id} type="button" onClick={() => onRecover?.(action.id)}>
              {action.label}
            </button>
          ))
        : null}
      {model.phase === "review" ? (
        <button
          type="button"
          disabled={busy}
          onClick={() => onConfirm?.({}, { nativeEvent: { isTrusted: true } })}
        >
          {model.confirmLabel}
        </button>
      ) : null}
    </div>
  ),
}));

vi.mock("@/lib/cache/cache-sync-service", () => ({
  CacheSyncService: {
    onOneLocationStateMutated: vi.fn(),
  },
}));

vi.mock("@/lib/one-location/one-location-state-resource", () => ({
  OneLocationStateResource: {
    invalidate: vi.fn(),
  },
}));

vi.mock("@/lib/feed/feed-events", () => ({
  dispatchFeedStateChanged: vi.fn(),
}));

const RECIPIENTS: OneLocationRecipient[] = [
  {
    userId: "user-asha",
    displayName: "Asha Meena",
    canReceiveLocation: true,
    keyId: "key-asha",
  },
  {
    userId: "user-liam",
    displayName: "Liam Patel",
    canReceiveLocation: true,
    keyId: "key-liam",
  },
];

const FAMILY_CIRCLE: OneLocationCircleSummary = {
  id: "circle-family",
  name: "Family",
  kind: "family",
  memberCount: 2,
  createdAt: "2026-12-01T00:00:00Z",
};

describe("formatCircleSkipReason", () => {
  it("maps backend skip codes to short plain-English explanations", () => {
    expect(formatCircleSkipReason("direct_connection_required")).toBe("Connect first");
    expect(formatCircleSkipReason("invite_cooldown")).toBe("Try again later");
    expect(formatCircleSkipReason("left_recently")).toBe("Try again later");
    expect(formatCircleSkipReason("already_member")).toBe("Already in this Circle");
    expect(formatCircleSkipReason("unexpected_backend_code")).toBe("Couldn't be added");
    expect(formatCircleSkipReason("")).toBe("Couldn't be added");
  });
});

describe("LocationChatE2eActions Circle receipts", () => {
  beforeEach(() => {
    vi.spyOn(OneLocationService, "getState").mockResolvedValue({
      recipients: RECIPIENTS,
      ownerGrants: [],
      receivedGrants: [],
      incomingRequests: [],
      outgoingRequests: [],
      publicInvites: [],
      smsContactUserIds: [],
    } as never);
    vi.spyOn(OneLocationService, "listCircles").mockResolvedValue([FAMILY_CIRCLE]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reports who joined and who was skipped on a partial create-and-add batch", async () => {
    const onConversationText = vi.fn();
    const createSpy = vi
      .spyOn(OneLocationService, "createNamedCircle")
      .mockResolvedValue({ id: "circle-trip", name: "Road Trip", kind: "other" } as never);
    const addSpy = vi.spyOn(OneLocationService, "addNamedCircleMembers").mockResolvedValue({
      added: ["user-asha"],
      invited: [],
      skipped: ["user-liam"],
      skippedReasons: { "user-liam": "invite_cooldown" },
    });

    render(
      <LocationChatE2eActions
        proposal={{
          action: "manage_circles",
          circleMemberOp: "create",
          circles: ["Road Trip"],
          people: ["Asha", "Liam"],
        }}
        ownerId="owner-1"
        token="tok-1"
        allowReview
        onConversationText={onConversationText}
      />,
    );

    const confirm = await screen.findByRole("button", { name: "Create Circle" });
    await waitFor(() => expect(confirm).not.toBeDisabled());
    expect(screen.queryByText(/they join only if they accept/i)).toBeNull();

    fireEvent.click(confirm);

    const expected =
      "Created Road Trip Circle: added Asha Meena; skipped Liam Patel (Try again later).";
    await waitFor(() => expect(onConversationText).toHaveBeenCalledWith(expected));
    expect(screen.getByText(expected)).toBeTruthy();
    expect(screen.queryByText(/invite_cooldown/i)).toBeNull();
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(addSpy).toHaveBeenCalledWith({
      vaultOwnerToken: "tok-1",
      circleId: "circle-trip",
      inviteeUserIds: ["user-asha", "user-liam"],
    });
  });

  it("names the Circle on the card left after Not now", async () => {
    const createSpy = vi.spyOn(OneLocationService, "createNamedCircle");
    render(
      <LocationChatE2eActions
        proposal={{ id: "cancel-home", action: "manage_circles", circleMemberOp: "create", circles: ["Home"], people: ["Asha"] }}
        ownerId="owner-1"
        token="tok-1"
        allowReview
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Not now" }));
    expect(await screen.findByRole("heading", { name: "Circle “Home”" })).toBeTruthy();
    expect(screen.getByText("Cancelled")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Location" })).toBeNull();
    expect(createSpy).not.toHaveBeenCalled();
  });

  it("reports legacy invitations accurately without claiming immediate membership", async () => {
    const onConversationText = vi.fn();
    vi.spyOn(OneLocationService, "addNamedCircleMembers").mockResolvedValue({
      added: [],
      invited: ["user-asha"],
      skipped: [],
      skippedReasons: {},
    });

    render(
      <LocationChatE2eActions
        proposal={{
          action: "manage_circles",
          circleMemberOp: "add",
          circles: ["Family"],
          people: ["Asha"],
        }}
        ownerId="owner-1"
        token="tok-1"
        allowReview
        onConversationText={onConversationText}
      />,
    );

    const confirm = await screen.findByRole("button", { name: "Add to Circle" });
    await waitFor(() => expect(confirm).not.toBeDisabled());
    fireEvent.click(confirm);

    const expected =
      "Sent a Circle invitation to Asha Meena for Family. They join if they accept.";
    await waitFor(() => expect(onConversationText).toHaveBeenCalledWith(expected));
    expect(screen.getByText("Invitation sent")).toBeTruthy();
    expect(screen.getByText(expected)).toBeTruthy();
  });

  it("reports all-ineligible responses without claiming anybody was added", async () => {
    const onConversationText = vi.fn();
    vi.spyOn(OneLocationService, "addNamedCircleMembers").mockResolvedValue({
      added: [],
      invited: [],
      skipped: ["user-asha", "user-liam"],
      skippedReasons: {
        "user-asha": "direct_connection_required",
        "user-liam": "unknown_reason",
      },
    });

    render(
      <LocationChatE2eActions
        proposal={{
          action: "manage_circles",
          circleMemberOp: "add",
          circles: ["Family"],
          people: ["Asha", "Liam"],
        }}
        ownerId="owner-1"
        token="tok-1"
        allowReview
        onConversationText={onConversationText}
      />,
    );

    const confirm = await screen.findByRole("button", { name: "Add to Circle" });
    await waitFor(() => expect(confirm).not.toBeDisabled());
    fireEvent.click(confirm);

    const expected =
      "Could not add anyone to Family: Asha Meena (Connect first), Liam Patel (Couldn't be added).";
    await waitFor(() => expect(onConversationText).toHaveBeenCalledWith(expected));
    expect(screen.getByText("Could not add to Circle")).toBeTruthy();
    expect(screen.getByText(expected)).toBeTruthy();
  });

  it("acknowledges an already-created Circle and retries only the membership add on failure", async () => {
    const onConversationText = vi.fn();
    const createSpy = vi
      .spyOn(OneLocationService, "createNamedCircle")
      .mockResolvedValue({ id: "circle-weekend", name: "Weekend", kind: "other" } as never);
    const addSpy = vi
      .spyOn(OneLocationService, "addNamedCircleMembers")
      .mockRejectedValueOnce(new Error("Every selected person must still be a connection."))
      .mockResolvedValueOnce({
        added: ["user-asha"],
        invited: [],
        skipped: [],
        skippedReasons: {},
      });

    render(
      <LocationChatE2eActions
        proposal={{
          action: "manage_circles",
          circleMemberOp: "create",
          circles: ["Weekend"],
          people: ["Asha"],
        }}
        ownerId="owner-1"
        token="tok-1"
        allowReview
        onConversationText={onConversationText}
      />,
    );

    const confirm = await screen.findByRole("button", { name: "Create Circle" });
    await waitFor(() => expect(confirm).not.toBeDisabled());
    fireEvent.click(confirm);

    await screen.findByText(
      /Created Weekend Circle, but adding members failed: Every selected person must still be a connection\./i,
    );
    expect(onConversationText).not.toHaveBeenCalled();

    const retry = screen.getByRole("button", { name: "Retry adding members" });
    fireEvent.click(retry);

    const expected = "Created Weekend Circle and added Asha Meena.";
    await waitFor(() => expect(onConversationText).toHaveBeenCalledWith(expected));
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(addSpy).toHaveBeenCalledTimes(2);
    expect(addSpy).toHaveBeenLastCalledWith({
      vaultOwnerToken: "tok-1",
      circleId: "circle-weekend",
      inviteeUserIds: ["user-asha"],
    });
  });

  it("surfaces unmatched contacts in both review and result instead of silently omitting them", async () => {
    const onConversationText = vi.fn();
    vi.spyOn(OneLocationService, "createNamedCircle").mockResolvedValue({
      id: "circle-mixed",
      name: "Hiking",
      kind: "other",
    } as never);
    vi.spyOn(OneLocationService, "addNamedCircleMembers").mockResolvedValue({
      added: ["user-asha"],
      invited: [],
      skipped: [],
      skippedReasons: {},
    });

    const view = render(
      <LocationChatE2eActions
        proposal={{
          action: "manage_circles",
          circleMemberOp: "create",
          circles: ["Hiking"],
          people: ["Asha", "Ghost"],
        }}
        ownerId="owner-1"
        token="tok-1"
        allowReview
        onConversationText={onConversationText}
      />,
    );

    const createBtn = await screen.findByRole("button", { name: "Create Circle" });
    await waitFor(() => expect(createBtn).not.toBeDisabled());
    expect(screen.getByText("Not found")).toBeTruthy();
    expect(screen.getByText("Ghost")).toBeTruthy();
    expect(
      screen.getByText(/Could not find Ghost in your Location connections/i),
    ).toBeTruthy();

    fireEvent.click(createBtn);
    const expectedCreate =
      "Created Hiking Circle: added Asha Meena; skipped Ghost (Not found in connections).";
    await waitFor(() => expect(onConversationText).toHaveBeenCalledWith(expectedCreate));
    expect(screen.getByText(expectedCreate)).toBeTruthy();
    view.unmount();

    onConversationText.mockClear();
    render(
      <LocationChatE2eActions
        proposal={{
          action: "manage_circles",
          circleMemberOp: "add",
          circles: ["Family"],
          people: ["Asha", "Ghost"],
        }}
        ownerId="owner-1"
        token="tok-1"
        allowReview
        onConversationText={onConversationText}
      />,
    );

    const addBtn = await screen.findByRole("button", { name: "Add to Circle" });
    await waitFor(() => expect(addBtn).not.toBeDisabled());
    expect(
      screen.getByText(/Could not find Ghost in your Location connections/i),
    ).toBeTruthy();

    fireEvent.click(addBtn);
    const expectedAdd =
      "Added Asha Meena to Family. Skipped Ghost (Not found in connections).";
    await waitFor(() => expect(onConversationText).toHaveBeenCalledWith(expectedAdd));
    expect(screen.getByText(expectedAdd)).toBeTruthy();
  });
});

describe("Two connections with one name", () => {
  const robin = (userId: string, displayName: string, maskedPhone?: string): OneLocationRecipient => ({
    userId, displayName, canReceiveLocation: true, keyId: `key-${userId}`, maskedPhone,
  });
  const SHAH = robin("user-robin-shah", "Robin Shah");
  const VALE = robin("user-robin-vale", "Robin Vale");
  const TWIN_A = robin("user-twin-a", "Robin", "•••• 11");
  const TWIN_B = robin("user-twin-b", "Robin");

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function open(recipients: OneLocationRecipient[], op: "add" | "create" | "remove") {
    vi.spyOn(OneLocationService, "getState").mockResolvedValue({
      recipients, ownerGrants: [], receivedGrants: [], publicInvites: [], smsContactUserIds: [],
    } as never);
    vi.spyOn(OneLocationService, "listCircles").mockResolvedValue([FAMILY_CIRCLE]);
    vi.spyOn(OneLocationService, "getCircle").mockResolvedValue({
      ...FAMILY_CIRCLE,
      members: [{ userId: "owner-1" }, ...(op === "remove" ? recipients : [])].map(({ userId }) => ({ userId })),
    } as never);
    const create = vi
      .spyOn(OneLocationService, "createNamedCircle")
      .mockResolvedValue({ id: "circle-trip", name: "Road Trip", kind: "other" } as never);
    const add = vi.spyOn(OneLocationService, "addNamedCircleMembers").mockImplementation(
      async ({ inviteeUserIds }) =>
        ({ added: inviteeUserIds, invited: [], skipped: [], skippedReasons: {} }) as never,
    );
    const remove = vi
      .spyOn(OneLocationService, "removeNamedCircleMember")
      .mockResolvedValue(undefined as never);
    const said = vi.fn();
    render(
      <LocationChatE2eActions
        proposal={{
          id: `robins-${op}-${recipients.map((one) => one.userId).join("-")}`,
          action: "manage_circles",
          circleMemberOp: op,
          circles: [op === "create" ? "Road Trip" : "Family"],
          people: ["Robin"],
          autoExecute: true,
        }}
        ownerId="owner-1"
        token="tok-1"
        allowReview
        onConversationText={said}
      />,
    );
    return { create, add, remove, said };
  }

  it.each([
    ["add", [SHAH, VALE]],
    ["add", [VALE, SHAH]],
    ["create", [SHAH, VALE]],
    ["create", [VALE, SHAH]],
    ["remove", [SHAH, VALE]],
    ["remove", [VALE, SHAH]],
  ] as const)("asks which Robin before it can %s, whatever the order", async (op, order) => {
    const { create, add, remove, said } = open([...order], op);
    const pick = await screen.findByRole("button", { name: "Robin Vale" });
    expect(screen.getByRole("button", { name: "Robin Shah" })).toBeTruthy();
    expect(said).toHaveBeenLastCalledWith(
      "You’re connected with 2 people who match Robin. Choose who you mean below.",
    );
    expect(create).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();

    fireEvent.click(pick);
    await waitFor(() => expect(op === "remove" ? remove : add).toHaveBeenCalledTimes(1));
    const [call] = (op === "remove" ? remove : add).mock.calls[0]!;
    expect(JSON.stringify(call)).toContain("user-robin-vale");
    expect(JSON.stringify(call)).not.toContain("user-robin-shah");
  });

  it("tells two people with the very same name apart without showing an internal id", async () => {
    const { add } = open([TWIN_A, TWIN_B], "add");
    expect(await screen.findByRole("button", { name: "Robin (•••• 11)" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Robin (2 of 2)" }));
    await waitFor(() => expect(add).toHaveBeenCalledTimes(1));
    expect(add.mock.calls[0]![0].inviteeUserIds).toEqual(["user-twin-b"]);
    expect(document.body.textContent).not.toContain("user-twin");
  });

  it("does not ask when the full name was said", async () => {
    const exact = robin("user-robin", "Robin", "•••• 22");
    const { add } = open([SHAH, exact], "add");
    await waitFor(() => expect(add).toHaveBeenCalledTimes(1));
    expect(add.mock.calls[0]![0].inviteeUserIds).toEqual(["user-robin"]);
  });

  it("asks before creating a Circle when a space-insensitive prefix matches two connections (Sharukhan vs Sharu Khan)", async () => {
    const sharukhan = robin("user-sharukhan", "Sharukhan");
    const sharuKhan = robin("user-sharu-khan", "Sharu Khan");
    vi.spyOn(OneLocationService, "getState").mockResolvedValue({
      recipients: [sharukhan, sharuKhan],
      ownerGrants: [],
      receivedGrants: [],
      requests: [],
      publicInvites: [],
      circles: [],
    } as never);
    vi.spyOn(OneLocationService, "listRecipients").mockResolvedValue([sharukhan, sharuKhan]);
    vi.spyOn(OneLocationService, "listCircles").mockResolvedValue([]);
    const create = vi
      .spyOn(OneLocationService, "createNamedCircle")
      .mockResolvedValue({ id: "circle-weekend", name: "Weekend", kind: "other" } as never);
    const add = vi.spyOn(OneLocationService, "addNamedCircleMembers").mockImplementation(
      async ({ inviteeUserIds }) =>
        ({ added: inviteeUserIds, invited: [], skipped: [], skippedReasons: {} }) as never,
    );
    const said = vi.fn();

    render(
      <LocationChatE2eActions
        proposal={{
          id: "sharukh-disambig-create",
          action: "manage_circles",
          circleMemberOp: "create",
          circles: ["Weekend"],
          people: ["Sharukh"],
          autoExecute: true,
        }}
        ownerId="owner-1"
        token="tok-1"
        allowReview
        onConversationText={said}
      />,
    );

    const pick = await screen.findByRole("button", { name: "Sharu Khan" });
    expect(screen.getByRole("button", { name: "Sharukhan" })).toBeTruthy();
    expect(create).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();

    fireEvent.click(pick);
    await waitFor(() => expect(add).toHaveBeenCalledTimes(1));
    expect(add.mock.calls[0]![0].inviteeUserIds).toEqual(["user-sharu-khan"]);
  });
});

describe("InviteToCircleFlow skip reason formatting", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders plain-English skip reasons instead of raw backend codes", async () => {
    vi.spyOn(OneLocationService, "getCircleOverview").mockResolvedValue({
      id: "circle-family",
      name: "Family",
      kind: "family",
      memberCount: 1,
      viewerCapabilities: { canInviteMembers: true },
    } as never);
    vi.spyOn(
      OneLocationService,
      "listNamedCircleEligibleConnectionsPage",
    ).mockResolvedValue({
      eligibleConnections: [
        { connectionId: "conn-asha", userId: "user-asha", displayName: "Asha Meena" },
        { connectionId: "conn-liam", userId: "user-liam", displayName: "Liam Patel" },
      ],
      pendingInvites: [],
      remainingCapacity: 5,
      total: 2,
      page: 1,
      limit: 50,
      hasMore: false,
    } as never);
    vi.spyOn(OneLocationService, "listNamedCircleMemberInvites").mockResolvedValue([]);
    vi.spyOn(OneLocationService, "addNamedCircleMembers").mockResolvedValue({
      added: ["user-asha"],
      invited: [],
      skipped: ["user-liam"],
      skippedReasons: { "user-liam": "direct_connection_required" },
    });

    render(<InviteToCircleFlow circleId="circle-family" />);

    const ashaBox = await screen.findByRole("checkbox", { name: "Add Asha Meena" });
    const liamBox = screen.getByRole("checkbox", { name: "Add Liam Patel" });
    fireEvent.click(ashaBox);
    fireEvent.click(liamBox);
    fireEvent.click(screen.getByTestId("invite-send"));

    const outcome = await screen.findByTestId("invite-outcome");
    expect(outcome.textContent).toContain("Asha Meena is in Family.");
    expect(outcome.textContent).toContain("Liam Patel — Connect first");
    expect(outcome.textContent).not.toContain("direct_connection_required");
  });
});
