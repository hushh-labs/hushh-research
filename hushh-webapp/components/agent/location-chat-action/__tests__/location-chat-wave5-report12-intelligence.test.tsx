// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LocationConversationReply } from "@/lib/agent/main-chat-location-conversation";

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

vi.mock("../location-chat-action-card", () => ({
  LocationChatActionCard: ({
    model,
    onConfirm,
    onSelectionChange,
    onDismiss,
  }: {
    model: {
      title: string;
      description?: string;
      status?: string;
      confirmLabel?: string;
      dismissLabel?: string;
      choiceId?: string;
      choices?: Array<{ id: string; label: string; detail?: string }>;
      duration?: { minutes?: number; options: readonly number[] };
    };
    onConfirm?: (
      input: { choiceId?: string; durationMinutes?: number },
      event: { nativeEvent: { isTrusted: boolean } },
    ) => void;
    onSelectionChange?: (selection: { choiceId?: string; durationMinutes?: number }) => void;
    onDismiss?: () => void;
  }) => {
    const hasChoice = !model.choices || model.choices.some((c) => c.id === model.choiceId);
    const hasDuration = !model.duration || model.duration.minutes !== undefined;
    return (
      <div data-testid="mock-card">
        <h3>{model.title}</h3>
        {model.description ? <p>{model.description}</p> : null}
        {model.status ? <p>{model.status}</p> : null}
        {model.choices?.map((choice) => (
          <button
            key={choice.id}
            type="button"
            data-testid={`choice-${choice.id}`}
            onClick={() =>
              onSelectionChange?.({
                choiceId: choice.id,
                durationMinutes: model.duration?.minutes,
              })
            }
          >
            {choice.label}
          </button>
        ))}
        {model.confirmLabel && onConfirm ? (
          <button
            type="button"
            disabled={!hasChoice || !hasDuration}
            onClick={() =>
              onConfirm(
                { choiceId: model.choiceId, durationMinutes: model.duration?.minutes },
                { nativeEvent: { isTrusted: true } },
              )
            }
          >
            {model.confirmLabel}
          </button>
        ) : null}
        {model.dismissLabel && onDismiss ? (
          <button type="button" onClick={onDismiss}>
            {model.dismissLabel}
          </button>
        ) : null}
      </div>
    );
  },
}));

import {
  LocationChatCheckIn,
  checkInPlaceMatchesAddress,
} from "../location-chat-check-in";

describe("Wave 5 Report 12 + GPS-grounded Check-In intelligence", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getPermissionStateMock.mockResolvedValue({ state: "granted", precise: true });
    getNearbyPresenceMock.mockResolvedValue({ presence: null, attendees: [] });
    captureCurrentPositionMock.mockResolvedValue({
      latitude: 18.559,
      longitude: 73.786,
      accuracyM: 12,
      capturedAt: new Date().toISOString(),
      sourcePlatform: "web",
    });
    checkInNearbyMock.mockResolvedValue({ active: true });
    checkoutNearbyMock.mockResolvedValue({ active: false });
  });

  it("validates typed check-in place names against reverse-geocoded GPS addresses", () => {
    expect(checkInPlaceMatchesAddress("Office", "Baner Road, Pune, Maharashtra")).toBe(true);
    expect(checkInPlaceMatchesAddress("Home", "Kothrud, Pune")).toBe(true);
    expect(checkInPlaceMatchesAddress("Third Wave Baner", "Baner Road, Pune, India")).toBe(true);
    expect(checkInPlaceMatchesAddress("Taj Hotel", "Baner Road, Pune, Maharashtra, India")).toBe(false);
    expect(checkInPlaceMatchesAddress("Gateway of India", "Hinjewadi Phase 2, Pune")).toBe(false);
  });

  it("truthfully explains when requested place (Taj Hotel) is not within 500 m and lists real nearby venues instead (Bug 2.17)", async () => {
    nearbyPlacesMock.mockResolvedValue([
      {
        placeId: "place-baner-cafe",
        name: "Third Wave Baner",
        text: "Third Wave Baner",
        address: "Baner Road, Pune",
        distanceMeters: 45,
      },
    ]);
    reverseGeocodeMock.mockResolvedValue({
      formattedAddress: "Baner Road, Pune, Maharashtra",
      name: "Baner Road",
    });

    const transcript = vi.fn();
    render(
      <LocationChatCheckIn
        proposal={{
          id: "checkin-taj-mismatch",
          action: "nearby_check_in",
          checkInPlace: "Taj Hotel",
        }}
        ownerId="owner-1"
        token="tok-1"
        onChanged={vi.fn()}
        onBack={vi.fn()}
        onConversationText={transcript}
      />,
    );

    expect(await screen.findByText(/Baner Road, Pune, Maharashtra/)).toBeTruthy();
    expect(screen.getByText(/Taj Hotel.*isn’t within 500 m/i)).toBeTruthy();
    expect(screen.getByText(/People checked in nearby will see your name and photo/i)).toBeTruthy();
    expect(screen.getByText("Third Wave Baner")).toBeTruthy();
    expect(screen.queryByText(/private check-in/i)).toBeNull();
    expect(checkInNearbyMock).not.toHaveBeenCalled();

    const checkInBtn = await screen.findByRole("button", { name: "Check in here" });
    // On a venue mismatch, confirmation stays disabled until an alternative is explicitly chosen.
    expect(checkInBtn).toBeDisabled();
    fireEvent.click(screen.getByTestId("choice-0"));
    expect(checkInBtn).not.toBeDisabled();
    fireEvent.click(checkInBtn);
    await waitFor(() => expect(checkInNearbyMock).toHaveBeenCalledTimes(1));
    expect(checkInNearbyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        placeId: "place-baner-cafe",
        durationMinutes: 60,
      }),
    );
  });

  it("prioritizes matching nearby venue to top slot and honors requested durationHours", async () => {
    nearbyPlacesMock.mockResolvedValue([
      {
        placeId: "place-other",
        name: "Random Pharmacy",
        text: "Random Pharmacy",
        address: "Kota",
        distanceMeters: 15,
      },
      {
        placeId: "place-sukhdham",
        name: "B-21, Sukhdham Enclave",
        text: "B-21, Sukhdham Enclave",
        address: "Kota, Rajasthan",
        distanceMeters: 22,
      },
    ]);

    render(
      <LocationChatCheckIn
        proposal={{
          id: "checkin-sukhdham-30m",
          action: "nearby_check_in",
          checkInPlace: "Sukhdham Enclave",
          durationHours: 0.5,
        }}
        ownerId="owner-1"
        token="tok-1"
        onChanged={vi.fn()}
        onBack={vi.fn()}
        onConversationText={vi.fn()}
      />,
    );

    expect(await screen.findByTestId("choice-0")).toHaveTextContent("B-21, Sukhdham Enclave");
    const checkInBtn = await screen.findByRole("button", { name: "Check in here" });
    fireEvent.click(checkInBtn);
    await waitFor(() => expect(checkInNearbyMock).toHaveBeenCalledTimes(1));
    expect(checkInNearbyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        placeId: "place-sukhdham",
        durationMinutes: 30,
      }),
    );
  });

  it("ignores short or address-substring chat replies ('hi', 'road', 'pune') while allowing exact venue or ordinal check-in and unregisters after checkout", async () => {
    nearbyPlacesMock.mockResolvedValue([
      {
        placeId: "place-baner-cafe",
        name: "Third Wave Baner",
        text: "Third Wave Baner",
        address: "Baner Road, Pune",
        distanceMeters: 45,
      },
      {
        placeId: "place-second",
        name: "City Central Library",
        text: "City Central Library",
        address: "Baner Road, Pune",
        distanceMeters: 120,
      },
    ]);

    let latestReplyHandler: LocationConversationReply | null = null;
    render(
      <LocationChatCheckIn
        proposal={{
          id: "checkin-reply-guard",
          action: "nearby_check_in",
        }}
        ownerId="owner-1"
        token="tok-1"
        onChanged={vi.fn()}
        onBack={vi.fn()}
        onConversationText={vi.fn()}
        onConversationReply={(handler) => {
          latestReplyHandler = handler;
        }}
      />,
    );

    expect(await screen.findByText("Third Wave Baner")).toBeTruthy();
    expect(latestReplyHandler).not.toBeNull();

    // Casual/short/address-substring replies must NOT publish a public check-in.
    expect(latestReplyHandler!("hi")).toBe(false);
    expect(latestReplyHandler!("road")).toBe(false);
    expect(latestReplyHandler!("pune")).toBe(false);
    expect(checkInNearbyMock).not.toHaveBeenCalled();

    // Typing a venue name selects it and asks for explicit confirmation before publishing.
    await act(async () => {
      expect(latestReplyHandler!("Third Wave Baner")).toEqual({
        handled: true,
        immediateReplyText:
          'Selected Third Wave Baner for 1 hour. Tap Check in here to confirm.',
      });
    });
    expect(checkInNearbyMock).not.toHaveBeenCalled();

    // "yes" sends nothing. The tap checks in at the selected venue.
    expect(latestReplyHandler!("yes")).toEqual({ tap: "Check in here" });
    expect(checkInNearbyMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Check in here" }));
    await waitFor(() => expect(checkInNearbyMock).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("Checked in nearby")).toBeTruthy();
    expect(checkInNearbyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        placeId: "place-baner-cafe",
        durationMinutes: 60,
      }),
    );

    // Checking out unregisters the reply handler so stale places can never re-trigger.
    await act(async () => {
      expect(latestReplyHandler!("check out")).toBe(true);
    });
    await waitFor(() => expect(checkoutNearbyMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(latestReplyHandler).toBeNull());
  });

  it("selects the ordinal place ('2') and asks for confirmation before checking in", async () => {
    nearbyPlacesMock.mockResolvedValue([
      {
        placeId: "place-first",
        name: "Third Wave Baner",
        text: "Third Wave Baner",
        address: "Baner Road, Pune",
        distanceMeters: 45,
      },
      {
        placeId: "place-second",
        name: "City Central Library",
        text: "City Central Library",
        address: "Baner Road, Pune",
        distanceMeters: 120,
      },
    ]);

    let latestReplyHandler: LocationConversationReply | null = null;
    render(
      <LocationChatCheckIn
        proposal={{
          id: "checkin-ordinal-reply",
          action: "nearby_check_in",
        }}
        ownerId="owner-1"
        token="tok-1"
        onChanged={vi.fn()}
        onBack={vi.fn()}
        onConversationText={vi.fn()}
        onConversationReply={(handler) => {
          latestReplyHandler = handler;
        }}
      />,
    );

    expect(await screen.findByText("City Central Library")).toBeTruthy();
    await act(async () => {
      expect(latestReplyHandler!("2")).toEqual({
        handled: true,
        immediateReplyText:
          'Selected City Central Library for 1 hour. Tap Check in here to confirm.',
      });
    });
    expect(checkInNearbyMock).not.toHaveBeenCalled();

    expect(latestReplyHandler!("yes")).toEqual({ tap: "Check in here" });
    expect(checkInNearbyMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Check in here" }));
    await waitFor(() => expect(checkInNearbyMock).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("Checked in nearby")).toBeTruthy();
    expect(checkInNearbyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        placeId: "place-second",
        durationMinutes: 60,
      }),
    );
  });
});
