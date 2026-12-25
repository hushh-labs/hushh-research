// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { LocationChatActionModel } from "@/components/agent/location-chat-action/location-chat-action-card";
import { LocationChatE2eActions } from "@/components/agent/location-chat-action/location-chat-e2e-actions";
import {
  discardLocationChatDirectory,
  markLocationProposalSettled,
  readLocationProposalSettlement,
} from "@/lib/agent/location-chat-cache-store";
import { OneLocationService } from "@/lib/one-location/service";
import type { OneLocationCircleSummary, OneLocationRecipient } from "@/lib/one-location/types";

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() },
}));

vi.mock("@/components/agent/location-chat-action/location-chat-action-card", () => ({
  LocationChatActionCard: ({
    model,
    busy,
    onConfirm,
    onDismiss,
  }: {
    model: LocationChatActionModel;
    busy?: boolean;
    onConfirm?: (input: Record<string, never>, event: { nativeEvent: { isTrusted: boolean } }) => void;
    onDismiss?: () => void;
  }) => (
    <div data-testid="location-chat-action-card">
      <h3>{model.title}</h3>
      {model.description ? <p>{model.description}</p> : null}
      {"status" in model && model.status ? <p>{model.status}</p> : null}
      {model.error ? <p role="alert">{model.error}</p> : null}
      {onDismiss ? <button type="button" onClick={onDismiss}>Not now</button> : null}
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
  CacheSyncService: { onOneLocationStateMutated: vi.fn() },
}));

vi.mock("@/lib/one-location/one-location-state-resource", () => ({
  OneLocationStateResource: { invalidate: vi.fn() },
}));

vi.mock("@/lib/feed/feed-events", () => ({
  dispatchFeedStateChanged: vi.fn(),
}));

const NEELESH: OneLocationRecipient = {
  userId: "user-neelesh-1",
  displayName: "Neelesh Hushh - 1",
  canReceiveLocation: true,
  keyId: "key-neelesh-1",
};

const JOINED_TRUSTED: OneLocationCircleSummary = {
  id: "circle-trusted-joined",
  name: "Trusted",
  kind: "other",
  systemKind: "trusted",
  role: "member",
  memberCount: 10,
  createdAt: "2026-12-01T00:00:00Z",
};

const OWNED_TRUSTED: OneLocationCircleSummary = {
  id: "circle-trusted-owned",
  name: "Trusted",
  kind: "other",
  systemKind: "trusted",
  role: "owner",
  memberCount: 3,
  createdAt: "2026-12-01T00:00:00Z",
};

describe("Wave 11.2 UAT P1 regression fixes (Rows 63 & 72)", () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    vi.spyOn(OneLocationService, "getState").mockResolvedValue({
      recipients: [NEELESH],
      ownerGrants: [],
      receivedGrants: [],
      incomingRequests: [],
      outgoingRequests: [],
      publicInvites: [],
      smsContactUserIds: [],
    } as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("Row 63: prefers owned Trusted circle over joined Trusted circle and never calls createNamedCircle or hits 403", async () => {
    const onConversationText = vi.fn();
    // Joined circle appears FIRST in API output, mirroring UAT state.
    vi.spyOn(OneLocationService, "listCircles").mockResolvedValue([JOINED_TRUSTED, OWNED_TRUSTED]);
    const getCircleSpy = vi.spyOn(OneLocationService, "getCircle").mockResolvedValue({
      ...OWNED_TRUSTED,
      members: [{ userId: "owner-1", role: "owner", displayName: "Owner" }],
    } as never);
    const createSpy = vi.spyOn(OneLocationService, "createNamedCircle");
    const addSpy = vi.spyOn(OneLocationService, "addNamedCircleMembers").mockResolvedValue({
      added: ["user-neelesh-1"],
      invited: [],
      skipped: [],
      skippedReasons: {},
    });

    render(
      <LocationChatE2eActions
        proposal={{
          id: "w112-row63-owned",
          action: "manage_circles",
          circleMemberOp: "create",
          circles: ["Trusted"],
          people: ["Neelesh Hushh - 1"],
          autoExecute: true,
        }}
        ownerId="owner-1"
        token="tok-1"
        allowReview
        onConversationText={onConversationText}
      />,
    );

    await waitFor(() => {
      expect(addSpy).toHaveBeenCalledWith({
        vaultOwnerToken: "tok-1",
        circleId: "circle-trusted-owned",
        inviteeUserIds: ["user-neelesh-1"],
      });
    });
    expect(getCircleSpy).toHaveBeenCalledWith({
      vaultOwnerToken: "tok-1",
      circleId: "circle-trusted-owned",
    });
    expect(createSpy).not.toHaveBeenCalled();
    expect(onConversationText).toHaveBeenCalledWith(
      expect.stringMatching(/You already have a Trusted circle/i),
    );
  });

  it("Row 63 review mode: never offers Create Circle when user already owns Trusted", async () => {
    vi.spyOn(OneLocationService, "listCircles").mockResolvedValue([JOINED_TRUSTED, OWNED_TRUSTED]);
    vi.spyOn(OneLocationService, "getCircle").mockResolvedValue({
      ...OWNED_TRUSTED,
      members: [],
    } as never);
    const createSpy = vi.spyOn(OneLocationService, "createNamedCircle");
    const addSpy = vi.spyOn(OneLocationService, "addNamedCircleMembers").mockResolvedValue({
      added: ["user-neelesh-1"],
      invited: [],
      skipped: [],
      skippedReasons: {},
    });

    render(
      <LocationChatE2eActions
        proposal={{
          id: "w112-row63-review",
          action: "manage_circles",
          circleMemberOp: "create",
          circles: ["Trusted"],
          people: ["Neelesh Hushh - 1"],
          autoExecute: false,
        }}
        ownerId="owner-1"
        token="tok-1"
        allowReview
      />,
    );

    const addBtn = await screen.findByRole("button", { name: "Add to Trusted" });
    expect(screen.queryByRole("button", { name: "Create Circle" })).toBeNull();
    fireEvent.click(addBtn);
    await waitFor(() => {
      expect(addSpy).toHaveBeenCalledWith({
        vaultOwnerToken: "tok-1",
        circleId: "circle-trusted-owned",
        inviteeUserIds: ["user-neelesh-1"],
      });
    });
    expect(createSpy).not.toHaveBeenCalled();
  });

  it("Row 63 member-only guard: explains non-owner status cleanly for add/remove/rename on a joined circle", async () => {
    const onConversationText = vi.fn();
    vi.spyOn(OneLocationService, "listCircles").mockResolvedValue([JOINED_TRUSTED]);
    vi.spyOn(OneLocationService, "getCircle").mockResolvedValue({
      ...JOINED_TRUSTED,
      members: [],
    } as never);
    const addSpy = vi.spyOn(OneLocationService, "addNamedCircleMembers");

    render(
      <LocationChatE2eActions
        proposal={{
          id: "w112-row63-member",
          action: "manage_circles",
          circleMemberOp: "add",
          circles: ["Trusted"],
          people: ["Neelesh Hushh - 1"],
          autoExecute: true,
        }}
        ownerId="owner-1"
        token="tok-1"
        allowReview
        onConversationText={onConversationText}
      />,
    );

    await waitFor(() => {
      expect(onConversationText).toHaveBeenCalledWith(
        expect.stringMatching(/member of Trusted, not its owner/i),
      );
    });
    expect(addSpy).not.toHaveBeenCalled();
  });

  it("Row 72: hides 'Proposed in an earlier turn.' after F5 reload in conversational mode and hydrates settled cache", async () => {
    vi.spyOn(OneLocationService, "listCircles").mockResolvedValue([OWNED_TRUSTED]);
    const onConversationText = vi.fn();
    const onFinished = vi.fn();

    // Case A: conversational reload without cached settlement -> renders null (never stale placeholder card).
    const { container, rerender } = render(
      <LocationChatE2eActions
        proposal={{
          id: "w112-row72-unsaved",
          action: "manage_circles",
          circleMemberOp: "create",
          circles: ["UAT Survival QA"],
          people: ["Neelesh Hushh - 1"],
        }}
        ownerId="owner-1"
        token="tok-1"
        allowReview={false}
        onFinished={onFinished}
        onConversationText={onConversationText}
      />,
    );

    expect(screen.queryByText(/Proposed in an earlier turn/i)).toBeNull();
    expect(screen.queryByRole("button", { name: /Create Circle/i })).toBeNull();
    expect(container.textContent).toBe("");

    // Case B: settled settlement cached in sessionStorage hydrates cleanly after ownerId mounts post-unlock.
    markLocationProposalSettled("owner-1", "w112-row72-saved", {
      title: "Circle created",
      status: "Created UAT Survival QA Circle and added Neelesh Hushh - 1.",
    });
    rerender(
      <LocationChatE2eActions
        proposal={{
          id: "w112-row72-saved",
          action: "manage_circles",
          circleMemberOp: "create",
          circles: ["UAT Survival QA"],
          people: ["Neelesh Hushh - 1"],
        }}
        ownerId="owner-1"
        token="tok-1"
        allowReview={false}
        onFinished={onFinished}
        onConversationText={onConversationText}
      />,
    );

    expect(screen.queryByText(/Proposed in an earlier turn/i)).toBeNull();
    expect(screen.queryByRole("button", { name: /Create Circle/i })).toBeNull();
    expect(await screen.findByText(/Created UAT Survival QA Circle/i)).toBeTruthy();
  });

  it("manage_links auto-revoke persists settlement synchronously before onConversationText and never mutates on reload", async () => {
    discardLocationChatDirectory("owner-1");
    const getStateSpy = vi.spyOn(OneLocationService, "getState").mockResolvedValue({
      ownerGrants: [],
      incomingGrants: [],
      requests: [],
      recipients: [],
      circles: [],
      publicInvites: [
        {
          id: "inv-live-1",
          ownerUserId: "owner-1",
          status: "active",
          durationHours: 0.25,
          expiresAt: "2099-01-01T00:00:00Z",
          publicUrl: "/one/location/view/neelesh.secret",
        },
      ],
    } as never);
    const revokeSpy = vi
      .spyOn(OneLocationService, "revokePublicInvite")
      .mockResolvedValue({ id: "inv-live-1", status: "revoked" } as never);

    let settlementSeenInsideCallback: ReturnType<typeof readLocationProposalSettlement> = null;
    const onConversationText = vi.fn((msg: string) => {
      if (msg.includes("Revoked 1 public location link")) {
        settlementSeenInsideCallback = readLocationProposalSettlement("owner-1", "manage-links-reload-1");
      }
    });

    const { unmount } = render(
      <LocationChatE2eActions
        proposal={{
          id: "manage-links-reload-1",
          action: "manage_links",
          autoExecute: true,
          stopAll: true,
        }}
        ownerId="owner-1"
        token="tok-1"
        allowReview={true}
        onConversationText={onConversationText}
      />,
    );

    await waitFor(() => {
      expect(revokeSpy).toHaveBeenCalledWith({
        vaultOwnerToken: "tok-1",
        inviteId: "inv-live-1",
      });
    });
    expect(onConversationText).toHaveBeenCalledWith(
      "Revoked 1 public location link. Your private shares remain active.",
    );
    expect(settlementSeenInsideCallback?.status).toBe(
      "Revoked 1 public location link. Your private shares remain active.",
    );
    unmount();

    // Simulate reload when backend now returns 0 active links: must NOT emit "You have no active public location links right now."
    getStateSpy.mockClear();
    getStateSpy.mockResolvedValue({
      ownerGrants: [],
      incomingGrants: [],
      requests: [],
      recipients: [],
      circles: [],
      publicInvites: [],
    } as never);
    const reloadConversationText = vi.fn();
    render(
      <LocationChatE2eActions
        proposal={{
          id: "manage-links-reload-1",
          action: "manage_links",
          autoExecute: true,
          stopAll: true,
        }}
        ownerId="owner-1"
        token="tok-1"
        allowReview={true}
        onConversationText={reloadConversationText}
      />,
    );

    await waitFor(() => {
      expect(getStateSpy).not.toHaveBeenCalled();
    });
    expect(reloadConversationText).not.toHaveBeenCalledWith(
      "You have no active public location links right now.",
    );
  });
});
