// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  dispatchLocationComposerReply,
  type LocationConversationReply,
} from "@/lib/agent/main-chat-location-conversation";

const getPermissionStateMock = vi.fn();
const captureCurrentPositionMock = vi.fn();
const nearbyPlacesMock = vi.fn();
const checkInNearbyMock = vi.fn();
const checkoutNearbyMock = vi.fn();
const reverseGeocodeMock = vi.fn();
const getNearbyPresenceMock = vi.fn();

vi.mock("@/lib/one-location/service", () => ({
  OneLocationService: {
    getPermissionState: (...args: unknown[]) => getPermissionStateMock(...args),
    captureCurrentPosition: (...args: unknown[]) => captureCurrentPositionMock(...args),
    nearbyPlaces: (...args: unknown[]) => nearbyPlacesMock(...args),
    checkInNearby: (...args: unknown[]) => checkInNearbyMock(...args),
    checkoutNearby: (...args: unknown[]) => checkoutNearbyMock(...args),
    reverseGeocode: (...args: unknown[]) => reverseGeocodeMock(...args),
    getNearbyPresence: (...args: unknown[]) => getNearbyPresenceMock(...args),
  },
}));

import { LocationChatCheckIn } from "../location-chat-check-in";

const VENUE_A = {
  placeId: "place-venue-a",
  name: "Venue A Coffee",
  text: "Venue A Coffee",
  address: "Baner Road, Pune",
  distanceMeters: 25,
};

const VENUE_B = {
  placeId: "place-venue-b",
  name: "Venue B Bakery",
  text: "Venue B Bakery",
  address: "Baner High Street, Pune",
  distanceMeters: 90,
};

describe("LocationChatCheckIn real-card consent, duration, and confirmation binding", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getPermissionStateMock.mockResolvedValue({ state: "granted", precise: true });
    getNearbyPresenceMock.mockResolvedValue({ presence: null, attendees: [] });
    captureCurrentPositionMock.mockResolvedValue({
      latitude: 18.559,
      longitude: 73.786,
      accuracyM: 10,
      capturedAt: new Date().toISOString(),
      sourcePlatform: "web",
    });
    nearbyPlacesMock.mockResolvedValue([VENUE_A, VENUE_B]);
    checkInNearbyMock.mockResolvedValue({ active: true });
    checkoutNearbyMock.mockResolvedValue({ active: false });
  });

  it("binds typed 'yes' confirmation to the exact reviewed venue (Venue B) and duration (120 minutes) selected on the real card", async () => {
    let replyHandler: LocationConversationReply | null = null;
    render(
      <LocationChatCheckIn
        proposal={{
          id: "checkin-venue-b-120-yes",
          action: "nearby_check_in",
        }}
        ownerId="owner-1"
        token="tok-1"
        onChanged={vi.fn()}
        onBack={vi.fn()}
        onConversationText={vi.fn()}
        onConversationReply={(handler) => {
          replyHandler = handler;
        }}
      />,
    );

    expect(await screen.findByText("Venue B Bakery")).toBeTruthy();
    expect(replyHandler).not.toBeNull();

    // Select Venue B and 2 hours (120 minutes) on the real LocationChatActionCard controls.
    fireEvent.click(screen.getByText("Venue B Bakery"));
    fireEvent.click(screen.getByText("2 hours"));

    // Confirm audience disclosure updates to reflect the chosen 2-hour duration.
    expect(screen.getByText(/People checked in nearby will see your name and photo for 2 hours\./i)).toBeTruthy();

    // Typing "yes" must submit the exact reviewed Venue B + 120 minutes (never places[0] or default 60m).
    await act(async () => {
      expect(replyHandler!("yes")).toBe(true);
    });

    await waitFor(() => expect(checkInNearbyMock).toHaveBeenCalledTimes(1));
    expect(checkInNearbyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        placeId: "place-venue-b",
        durationMinutes: 120,
        consentAccepted: true,
      }),
    );
  });

  it("refuses targeted legacy private check-in requests cleanly without broadening to nearby strangers", async () => {
    let replyHandler: LocationConversationReply | null = null;
    const onConversationText = vi.fn();
    const onFinished = vi.fn();
    render(
      <LocationChatCheckIn
        proposal={{
          id: "checkin-legacy-targeted-refusal",
          action: "check_in",
          people: ["Ankit"],
          circles: ["Family"],
          checkInPlace: "Office",
        }}
        ownerId="owner-1"
        token="tok-1"
        onChanged={vi.fn()}
        onBack={vi.fn()}
        onFinished={onFinished}
        onConversationText={onConversationText}
        onConversationReply={(handler) => {
          replyHandler = handler;
        }}
      />,
    );

    expect(await screen.findByText("Private check-in isn’t available")).toBeTruthy();
    expect(screen.getByText(/Ankit and Family/i)).toBeTruthy();
    expect(screen.getByText(/ask me to share your location with them instead/i)).toBeTruthy();
    expect(captureCurrentPositionMock).not.toHaveBeenCalled();
    expect(nearbyPlacesMock).not.toHaveBeenCalled();
    expect(checkInNearbyMock).not.toHaveBeenCalled();
    expect(replyHandler).toBeNull();
    expect(onFinished).toHaveBeenCalledWith(true);
    expect(onConversationText).toHaveBeenCalledWith(expect.stringMatching(/Ankit and Family/i));
  });

  it("never silently rewrites unsupported 15-minute or 90-minute durations into 30 or 60 minutes", async () => {
    for (const { hours, expectedLabel, chosenPill, expectedMinutes } of [
      { hours: 0.25, expectedLabel: /15 minutes isn’t available/i, chosenPill: "30 min", expectedMinutes: 30 },
      { hours: 1.5, expectedLabel: /1 hour 30 minutes isn’t available/i, chosenPill: "2 hours", expectedMinutes: 120 },
    ]) {
      vi.clearAllMocks();
      getPermissionStateMock.mockResolvedValue({ state: "granted", precise: true });
      getNearbyPresenceMock.mockResolvedValue({ presence: null, attendees: [] });
      captureCurrentPositionMock.mockResolvedValue({
        latitude: 18.559,
        longitude: 73.786,
        accuracyM: 10,
        capturedAt: new Date().toISOString(),
        sourcePlatform: "web",
      });
      nearbyPlacesMock.mockResolvedValue([VENUE_A, VENUE_B]);
      checkInNearbyMock.mockResolvedValue({ active: true });

      let replyHandler: LocationConversationReply | null = null;
      const { unmount } = render(
        <LocationChatCheckIn
          proposal={{
            id: `checkin-unsupported-${hours}`,
            action: "nearby_check_in",
            durationHours: hours,
          }}
          ownerId="owner-1"
          token="tok-1"
          onChanged={vi.fn()}
          onBack={vi.fn()}
          onConversationText={vi.fn()}
          onConversationReply={(handler) => {
            replyHandler = handler;
          }}
        />,
      );

      expect(await screen.findByText(expectedLabel)).toBeTruthy();
      expect(screen.getByText(/People checked in nearby will see your name and photo/i)).toBeTruthy();
      const submitBtn = screen.getByRole("button", { name: "Check in here" });
      expect(submitBtn).toBeDisabled();

      // Generic "yes" must NOT silently submit a rewritten duration and must NOT hold a pending lock.
      await act(async () => {
        const res = replyHandler!("yes");
        expect(res).toEqual({
          handled: true,
          immediateReplyText: "Choose 30 minutes, 1 hour, or 2 hours before checking in.",
        });
      });
      expect(checkInNearbyMock).not.toHaveBeenCalled();

      // Explicitly selecting a supported duration enables confirmation and submits that exact duration.
      fireEvent.click(screen.getByText(chosenPill));
      expect(submitBtn).not.toBeDisabled();
      await act(async () => {
        expect(replyHandler!("yes")).toBe(true);
      });
      await waitFor(() => expect(checkInNearbyMock).toHaveBeenCalledTimes(1));
      expect(checkInNearbyMock).toHaveBeenCalledWith(
        expect.objectContaining({
          placeId: "place-venue-a",
          durationMinutes: expectedMinutes,
          consentAccepted: true,
        }),
      );
      unmount();
    }
  });

  it("keeps the name/photo audience disclosure visible alongside venue-mismatch notice and blocks generic 'yes' until an alternative venue is chosen", async () => {
    reverseGeocodeMock.mockResolvedValue({
      formattedAddress: "Baner Road, Pune, Maharashtra",
      name: "Baner Road",
    });

    let replyHandler: LocationConversationReply | null = null;
    render(
      <LocationChatCheckIn
        proposal={{
          id: "checkin-mismatch-disclosure",
          action: "nearby_check_in",
          checkInPlace: "Taj Hotel",
        }}
        ownerId="owner-1"
        token="tok-1"
        onChanged={vi.fn()}
        onBack={vi.fn()}
        onConversationText={vi.fn()}
        onConversationReply={(handler) => {
          replyHandler = handler;
        }}
      />,
    );

    expect(await screen.findByText(/Taj Hotel.*isn’t within 500 m/i)).toBeTruthy();
    expect(screen.getByText(/People checked in nearby will see your name and photo for 1 hour\./i)).toBeTruthy();

    const submitBtn = screen.getByRole("button", { name: "Check in here" });
    expect(submitBtn).toBeDisabled();

    // Typing "yes" before choosing an alternative venue must NOT auto-submit places[0] or hold a pending lock.
    await act(async () => {
      const res = replyHandler!("yes");
      expect(res).toEqual({
        handled: true,
        immediateReplyText: "Choose a nearby place above before checking in.",
      });
    });
    expect(checkInNearbyMock).not.toHaveBeenCalled();
    expect(screen.getByText(/Choose a nearby place above before checking in\./i)).toBeTruthy();

    // After selecting Venue B explicitly, typing "yes" submits Venue B.
    fireEvent.click(screen.getByText("Venue B Bakery"));
    expect(submitBtn).not.toBeDisabled();
    await act(async () => {
      expect(replyHandler!("yes")).toBe(true);
    });
    await waitFor(() => expect(checkInNearbyMock).toHaveBeenCalledTimes(1));
    expect(checkInNearbyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        placeId: "place-venue-b",
        durationMinutes: 60,
        consentAccepted: true,
      }),
    );
  });

  it("keeps composer unlocked across '30 minutes' -> 'yes' and premature 'yes' -> select -> 'yes', while locking during real execution", async () => {
    // 1. "30 minutes" -> "yes" through the real composer reply dispatcher (starting from unsupported 15m).
    const pendingLockRef = { current: null as string | null };
    let replyHandler: LocationConversationReply | null = null;
    const onConversationText = vi.fn((_text: string) => {
      if (pendingLockRef.current === "checkin-composer-30m") pendingLockRef.current = null;
    });

    const first = render(
      <LocationChatCheckIn
        proposal={{
          id: "checkin-composer-30m",
          action: "nearby_check_in",
          durationHours: 0.25,
        }}
        ownerId="owner-1"
        token="tok-1"
        onChanged={vi.fn()}
        onBack={vi.fn()}
        onConversationText={onConversationText}
        onConversationReply={(handler) => {
          replyHandler = handler;
        }}
      />,
    );

    expect(await screen.findByText("Venue A Coffee")).toBeTruthy();
    expect(replyHandler).not.toBeNull();

    // "Open check-in" must expose a >= 44px touch target (min-h-11) and carry the requested 15m handoff.
    const openCheckInLink = screen.getByRole("link", { name: "Open check-in" });
    expect(openCheckInLink.className).toContain("min-h-11");
    expect(openCheckInLink.getAttribute("href")).toBe("/one/location/check-in?durationMinutes=15");

    // Step 1a: typing "30 minutes" selects locally WITHOUT locking the composer or showing "Checking Location…".
    let step1: ReturnType<typeof dispatchLocationComposerReply> | undefined;
    await act(async () => {
      step1 = dispatchLocationComposerReply({
        proposalId: "checkin-composer-30m",
        submittedText: "30 minutes",
        handle: replyHandler!,
        pendingLockRef,
      });
    });
    expect(step1).toEqual({
      status: "handled",
      immediate: true,
      assistantText: expect.stringMatching(/Selected 30 minutes at Venue A Coffee/i),
    });
    expect(pendingLockRef.current).toBeNull();
    expect(checkInNearbyMock).not.toHaveBeenCalled();
    expect(openCheckInLink.getAttribute("href")).toBe("/one/location/check-in?durationMinutes=30");

    // Step 1b: immediately typing "yes" is ACCEPTED (not refused) and holds the execution lock until settled.
    let step2: ReturnType<typeof dispatchLocationComposerReply> | undefined;
    await act(async () => {
      step2 = dispatchLocationComposerReply({
        proposalId: "checkin-composer-30m",
        submittedText: "yes",
        handle: replyHandler!,
        pendingLockRef,
      });
    });
    expect(step2).toEqual({
      status: "handled",
      immediate: false,
      assistantText: "Checking Location…",
    });
    await waitFor(() => expect(checkInNearbyMock).toHaveBeenCalledTimes(1));
    expect(checkInNearbyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        placeId: "place-venue-a",
        durationMinutes: 30,
        consentAccepted: true,
      }),
    );
    expect(pendingLockRef.current).toBeNull();
    first.unmount();

    // 2. Premature "yes" -> select Venue B -> "yes" on a venue mismatch.
    vi.clearAllMocks();
    getPermissionStateMock.mockResolvedValue({ state: "granted", precise: true });
    getNearbyPresenceMock.mockResolvedValue({ presence: null, attendees: [] });
    captureCurrentPositionMock.mockResolvedValue({
      latitude: 18.559,
      longitude: 73.786,
      accuracyM: 10,
      capturedAt: new Date().toISOString(),
      sourcePlatform: "web",
    });
    nearbyPlacesMock.mockResolvedValue([VENUE_A, VENUE_B]);
    reverseGeocodeMock.mockResolvedValue({
      formattedAddress: "Baner Road, Pune, Maharashtra",
      name: "Baner Road",
    });
    checkInNearbyMock.mockResolvedValue({ active: true });

    const mismatchLockRef = { current: null as string | null };
    let mismatchReplyHandler: LocationConversationReply | null = null;
    render(
      <LocationChatCheckIn
        proposal={{
          id: "checkin-composer-mismatch",
          action: "nearby_check_in",
          checkInPlace: "Taj Hotel",
        }}
        ownerId="owner-1"
        token="tok-1"
        onChanged={vi.fn()}
        onBack={vi.fn()}
        onConversationText={() => {
          if (mismatchLockRef.current === "checkin-composer-mismatch") mismatchLockRef.current = null;
        }}
        onConversationReply={(handler) => {
          mismatchReplyHandler = handler;
        }}
      />,
    );

    expect(await screen.findByText(/Taj Hotel.*isn’t within 500 m/i)).toBeTruthy();

    // Step 2a: premature "yes" returns immediate guidance without locking the composer.
    let premature: ReturnType<typeof dispatchLocationComposerReply> | undefined;
    await act(async () => {
      premature = dispatchLocationComposerReply({
        proposalId: "checkin-composer-mismatch",
        submittedText: "yes",
        handle: mismatchReplyHandler!,
        pendingLockRef: mismatchLockRef,
      });
    });
    expect(premature).toEqual({
      status: "handled",
      immediate: true,
      assistantText: "Choose a nearby place above before checking in.",
    });
    expect(mismatchLockRef.current).toBeNull();
    expect(checkInNearbyMock).not.toHaveBeenCalled();

    // Step 2b: user selects Venue B on the card, then immediately types "yes" -> accepted & submits Venue B.
    fireEvent.click(screen.getByText("Venue B Bakery"));
    let confirmAfterSelect: ReturnType<typeof dispatchLocationComposerReply> | undefined;
    await act(async () => {
      confirmAfterSelect = dispatchLocationComposerReply({
        proposalId: "checkin-composer-mismatch",
        submittedText: "yes",
        handle: mismatchReplyHandler!,
        pendingLockRef: mismatchLockRef,
      });
    });
    expect(confirmAfterSelect).toEqual({
      status: "handled",
      immediate: false,
      assistantText: "Checking Location…",
    });
    await waitFor(() => expect(checkInNearbyMock).toHaveBeenCalledTimes(1));
    expect(checkInNearbyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        placeId: "place-venue-b",
        durationMinutes: 60,
        consentAccepted: true,
      }),
    );
  });
});
