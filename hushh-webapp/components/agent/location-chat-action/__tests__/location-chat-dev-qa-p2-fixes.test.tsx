// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { LocationChatActionModel } from "@/components/agent/location-chat-action/location-chat-action-card";
import {
  LocationChatE2eActions,
  isE2eLocationAction,
} from "@/components/agent/location-chat-action/location-chat-e2e-actions";
import { parseMainLocationProposal } from "@/lib/agent/main-chat-location-contract";

const mockPause = vi.fn();
const mockResume = vi.fn();
const mockUpdateSettings = vi.fn();
const mockGetState = vi.fn();
const mockListRecipients = vi.fn();
const mockListCircles = vi.fn();
const mockAddSmsContact = vi.fn();
const mockRemoveSmsContact = vi.fn();
const mockWithdrawRequest = vi.fn();
const mockDeleteNamedCircle = vi.fn();

vi.mock("@/lib/one-location/service", () => ({
  OneLocationService: {
    getState: (...args: unknown[]) => mockGetState(...args),
    listRecipients: (...args: unknown[]) => mockListRecipients(...args),
    listCircles: (...args: unknown[]) => mockListCircles(...args),
    addSmsContact: (...args: unknown[]) => mockAddSmsContact(...args),
    removeSmsContact: (...args: unknown[]) => mockRemoveSmsContact(...args),
    withdrawRequest: (...args: unknown[]) => mockWithdrawRequest(...args),
    deleteNamedCircle: (...args: unknown[]) => mockDeleteNamedCircle(...args),
    listGeofences: vi.fn().mockResolvedValue({ rules: [] }),
    getActivity: vi.fn().mockResolvedValue({ events: [] }),
  },
}));

vi.mock("@/lib/location/account-settings", () => ({
  LocationAccountSettingsResource: { write: vi.fn() },
  locationSettingsErrorCode: (err: unknown) =>
    err && typeof err === "object" && "code" in err
      ? String((err as { code?: unknown }).code ?? "")
      : "",
  pauseLocationUpdates: (...args: unknown[]) => mockPause(...args),
  resumeLocationUpdates: (...args: unknown[]) => mockResume(...args),
  updateLocationAccountSettings: (...args: unknown[]) => mockUpdateSettings(...args),
}));

vi.mock("@/lib/one-location/location-control-state", () => ({
  readOneLocationControlState: vi.fn(() => ({ paused: false })),
  subscribeOneLocationControlState: vi.fn(() => () => {}),
  updateOneLocationControlState: vi.fn(),
}));

vi.mock("@/lib/one-location/one-location-state-resource", () => ({
  OneLocationStateResource: { invalidate: vi.fn() },
}));

vi.mock("@/lib/cache/cache-sync-service", () => ({
  CacheSyncService: { onOneLocationStateMutated: vi.fn() },
}));

vi.mock("@/lib/feed/feed-events", () => ({
  dispatchFeedStateChanged: vi.fn(),
}));

vi.mock("@/lib/one-location/sos-incident", () => ({
  clearSosIncident: vi.fn(),
}));

vi.mock("@/components/agent/location-chat-action/location-chat-action-card", () => ({
  LocationChatActionCard: ({
    model,
    busy,
    onConfirm,
    onRecover,
  }: {
    model: LocationChatActionModel;
    busy?: boolean;
    onConfirm?: (
      input: { choiceId?: string },
      event: { currentTarget: HTMLButtonElement; nativeEvent: { isTrusted: boolean } },
    ) => void;
    onRecover?: (
      actionId: string,
      event: { currentTarget: HTMLButtonElement; nativeEvent: { isTrusted: boolean } },
    ) => void;
  }) => (
    <div data-testid="location-chat-action-card" data-phase={model.phase}>
      <h3>{model.title}</h3>
      {model.description ? <p>{model.description}</p> : null}
      {"status" in model && model.status ? <p>{model.status}</p> : null}
      {model.error ? <p role="alert">{model.error}</p> : null}
      {model.phase === "review" ? (
        <button
          type="button"
          disabled={busy}
          onClick={(event) =>
            onConfirm?.({}, { currentTarget: event.currentTarget, nativeEvent: { isTrusted: true } })
          }
        >
          {model.confirmLabel}
        </button>
      ) : null}
      {"actions" in model && model.actions
        ? model.actions.map((action) => (
            <button
              key={action.id}
              type="button"
              disabled={busy}
              onClick={(event) =>
                onRecover?.(action.id, {
                  currentTarget: event.currentTarget,
                  nativeEvent: { isTrusted: true },
                })
              }
            >
              {action.label}
            </button>
          ))
        : null}
    </div>
  ),
}));

describe("Location Chat Dev QA Phase-2 Action Fixes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockListRecipients.mockResolvedValue([]);
  });

  it("BUG-2A: sms_contacts with smsContactOp='add' and 'remove' calls addSmsContact / removeSmsContact", async () => {
    const recipient = {
      userId: "u-nm",
      displayName: "Neelesh Meena",
      keyId: "k-nm",
      publicKeyJwk: { kty: "EC", crv: "P-256", x: "a", y: "b" },
      canReceiveLocation: true,
    };
    mockGetState.mockResolvedValueOnce({ recipients: [recipient], smsContactUserIds: [] });
    mockAddSmsContact.mockResolvedValueOnce(["u-nm"]);

    const { unmount } = render(
      <LocationChatE2eActions
        proposal={{
          id: "77777777-7777-4777-8777-777777777771",
          action: "sms_contacts",
          smsContactOp: "add",
          people: ["Neelesh Meena"],
        }}
        ownerId="owner-1"
        token="tok-1"
        allowReview
      />,
    );

    const addBtn = await screen.findByRole("button", { name: "Add emergency contact" });
    await waitFor(() => expect(addBtn).not.toBeDisabled());
    fireEvent.click(addBtn);

    await waitFor(() => {
      expect(mockAddSmsContact).toHaveBeenCalledWith({
        vaultOwnerToken: "tok-1",
        recipientUserId: "u-nm",
      });
    });
    expect(
      await screen.findByText(/Added Neelesh Meena to your SMS emergency contacts/i),
    ).toBeTruthy();
    unmount();

    mockGetState.mockResolvedValueOnce({ recipients: [recipient], smsContactUserIds: ["u-nm"] });
    mockRemoveSmsContact.mockResolvedValueOnce([]);
    render(
      <LocationChatE2eActions
        proposal={{
          id: "77777777-7777-4777-8777-777777777772",
          action: "sms_contacts",
          smsContactOp: "remove",
          people: ["Neelesh Meena"],
        }}
        ownerId="owner-1"
        token="tok-1"
        allowReview
      />,
    );

    const removeBtn = await screen.findByRole("button", { name: "Remove emergency contact" });
    await waitFor(() => expect(removeBtn).not.toBeDisabled());
    fireEvent.click(removeBtn);

    await waitFor(() => {
      expect(mockRemoveSmsContact).toHaveBeenCalledWith({
        vaultOwnerToken: "tok-1",
        recipientUserId: "u-nm",
      });
    });
  });

  it("BUG-2A-HYDRATION: sms_contacts(add) resolves connected contact from listRecipients when getState().recipients is empty", async () => {
    const directoryContact = {
      userId: "u-hushh-social",
      displayName: "hushh Social",
      keyId: "k-hs",
      publicKeyJwk: { kty: "EC", crv: "P-256", x: "a", y: "b" },
      canReceiveLocation: true,
    };
    mockGetState.mockResolvedValueOnce({ recipients: [], smsContactUserIds: [] });
    mockListRecipients.mockResolvedValueOnce([directoryContact]);
    mockAddSmsContact.mockResolvedValueOnce(["u-hushh-social"]);

    render(
      <LocationChatE2eActions
        proposal={{
          id: "77777777-7777-4777-8777-777777777779",
          action: "sms_contacts",
          smsContactOp: "add",
          people: ["hushh Social"],
        }}
        ownerId="owner-1"
        token="tok-1"
        allowReview
      />,
    );

    const addBtn = await screen.findByRole("button", { name: "Add emergency contact" });
    await waitFor(() => expect(addBtn).not.toBeDisabled());
    fireEvent.click(addBtn);

    await waitFor(() => {
      expect(mockAddSmsContact).toHaveBeenCalledWith({
        vaultOwnerToken: "tok-1",
        recipientUserId: "u-hushh-social",
      });
    });
    expect(
      await screen.findByText(/Added hushh Social to your SMS emergency contacts/i),
    ).toBeTruthy();
    expect(document.body.textContent ?? "").not.toMatch(/save my soul|\bsos\b|email/i);
  });

  it("BUG-2A-COMPOUND: matches unique prefix typo ('Roopman' -> 'ROOPMANN V') and offers 1-tap Send SMS alert carrying checkInMessage", async () => {
    const contact = {
      userId: "u-roopmann",
      displayName: "ROOPMANN V",
      keyId: "k-rv",
      publicKeyJwk: { kty: "EC", crv: "P-256", x: "a", y: "b" },
      canReceiveLocation: true,
    };
    mockGetState.mockResolvedValueOnce({ recipients: [], smsContactUserIds: [] });
    mockListRecipients.mockResolvedValueOnce([contact]);
    mockAddSmsContact.mockResolvedValueOnce(["u-roopmann"]);
    const onStartSmsAlert = vi.fn();

    render(
      <LocationChatE2eActions
        proposal={{
          id: "77777777-7777-4777-8777-777777777780",
          action: "sms_contacts",
          smsContactOp: "add",
          people: ["Roopman"],
          checkInMessage: "I am not safe",
        }}
        ownerId="owner-1"
        token="tok-1"
        allowReview
        onStartSmsAlert={onStartSmsAlert}
      />,
    );

    const addBtn = await screen.findByRole("button", { name: "Add emergency contact" });
    await waitFor(() => expect(addBtn).not.toBeDisabled());
    fireEvent.click(addBtn);

    await waitFor(() => {
      expect(mockAddSmsContact).toHaveBeenCalledWith({
        vaultOwnerToken: "tok-1",
        recipientUserId: "u-roopmann",
      });
    });
    const sendAlertBtn = await screen.findByRole("button", { name: "Send SMS alert" });
    fireEvent.click(sendAlertBtn);
    expect(onStartSmsAlert).toHaveBeenCalledExactlyOnceWith("I am not safe");
  });

  it("BUG-3: withdraw_request cancels a pending outgoing location request after confirmation", async () => {
    mockGetState.mockResolvedValueOnce({
      requests: [
        {
          id: "req-1",
          requesterUserId: "owner-1",
          ownerUserId: "u-nm",
          ownerDisplayName: "Neelesh Meena",
          status: "pending",
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
        },
      ],
    });
    mockWithdrawRequest.mockResolvedValueOnce({ id: "req-1", status: "withdrawn" });

    render(
      <LocationChatE2eActions
        proposal={{
          id: "77777777-7777-4777-8777-777777777774",
          action: "withdraw_request",
          people: ["Neelesh Meena"],
        }}
        ownerId="owner-1"
        token="tok-1"
        allowReview
      />,
    );

    const btn = await screen.findByRole("button", { name: "Cancel request" });
    await waitFor(() => expect(btn).not.toBeDisabled());
    fireEvent.click(btn);

    await waitFor(() => {
      expect(mockWithdrawRequest).toHaveBeenCalledWith({
        vaultOwnerToken: "tok-1",
        requestId: "req-1",
      });
    });
    expect(
      await screen.findByText(/Cancelled your location request to Neelesh Meena\./i),
    ).toBeTruthy();
  });

  it("BUG-6: manage_settings with sharingState='off' turns off account-level sharing", async () => {
    mockUpdateSettings.mockResolvedValueOnce({
      settings: { sharing_state: "off", sharingState: "off", precision: "precise" },
      transition: { changed: true, revoked_grant_ids: [], revoked_link_ids: [] },
    });
    const proposal = {
      id: "77777777-7777-4777-8777-777777777775",
      action: "manage_settings" as const,
      sharingState: "off" as const,
    };
    expect(isE2eLocationAction(proposal)).toBe(true);

    render(
      <LocationChatE2eActions
        proposal={proposal}
        ownerId="owner-1"
        token="tok-1"
        allowReview
      />,
    );

    const btn = await screen.findByRole("button", { name: "Turn off location sharing" });
    fireEvent.click(btn);

    await waitFor(() => {
      expect(mockUpdateSettings).toHaveBeenCalledWith("tok-1", {
        sharingState: "off",
        includeSos: false,
      });
    });
    expect(
      await screen.findByText(/Location sharing is now off for your account\./i),
    ).toBeTruthy();
  });

  it("BUG-7: pause_updates switches card title away from 'Location updates paused' to 'Updates resumed' after clicking Resume now", async () => {
    const pausedUntil = new Date(Date.now() + 30 * 60_000).toISOString();
    mockPause.mockResolvedValueOnce({ user_id: "owner-1", paused_until: pausedUntil, is_paused: true });
    mockResume.mockResolvedValueOnce({ user_id: "owner-1", paused_until: null, is_paused: false });

    render(
      <LocationChatE2eActions
        proposal={{
          id: "77777777-7777-4777-8777-777777777776",
          action: "pause_updates",
          durationHours: 0.5,
        }}
        ownerId="owner-1"
        token="tok-1"
        allowReview
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Pause updates" }));

    const resumeBtn = await screen.findByRole("button", { name: "Resume now" });
    expect(screen.getByText("Location updates paused")).toBeTruthy();

    fireEvent.click(resumeBtn);

    expect(await screen.findByText("Updates resumed")).toBeTruthy();
    expect(screen.getByText("Location updates resumed.")).toBeTruthy();
    expect(screen.queryByText("Location updates paused")).toBeNull();
  });

  it("BUG-9 & BUG-5: parses delete circle + place prefill proposals and deletes Circle on confirm", async () => {
    const parsedPlace = parseMainLocationProposal({
      id: "77777777-7777-4777-8777-777777777777",
      type: "location.chat_action",
      action: "manage_places",
      placeLabel: "Work",
      placeLatitude: 37.7897,
      placeLongitude: -122.4014,
    });
    expect(parsedPlace?.placeLabel).toBe("Work");
    expect(parsedPlace?.placeLatitude).toBe(37.7897);
    expect(parsedPlace?.placeLongitude).toBe(-122.4014);

    mockGetState.mockResolvedValueOnce({ recipients: [] });
    mockListCircles.mockResolvedValueOnce([{ id: "c-qa", name: "QA Circle", role: "owner" }]);
    mockDeleteNamedCircle.mockResolvedValueOnce(undefined);

    render(
      <LocationChatE2eActions
        proposal={{
          id: "77777777-7777-4777-8777-777777777778",
          action: "manage_circles",
          circleMemberOp: "delete",
          circles: ["QA Circle"],
        }}
        ownerId="owner-1"
        token="tok-1"
        allowReview
      />,
    );

    const delBtn = await screen.findByRole("button", { name: "Delete Circle" });
    await waitFor(() => expect(delBtn).not.toBeDisabled());
    fireEvent.click(delBtn);

    await waitFor(() => {
      expect(mockDeleteNamedCircle).toHaveBeenCalledWith({
        vaultOwnerToken: "tok-1",
        circleId: "c-qa",
      });
    });
    expect(await screen.findByText(/Deleted QA Circle Circle\./i)).toBeTruthy();
  });
});
