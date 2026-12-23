// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const getPermissionStateMock = vi.fn();
const captureCurrentPositionMock = vi.fn();
const nearbyPlacesMock = vi.fn();
const checkInNearbyMock = vi.fn();
const reverseGeocodeMock = vi.fn();
const getNearbyPresenceMock = vi.fn();

vi.mock("@/lib/one-location/service", () => ({
  OneLocationService: {
    getPermissionState: (...args: unknown[]) => getPermissionStateMock(...args),
    captureCurrentPosition: (...args: unknown[]) => captureCurrentPositionMock(...args),
    nearbyPlaces: (...args: unknown[]) => nearbyPlacesMock(...args),
    checkInNearby: (...args: unknown[]) => checkInNearbyMock(...args),
    reverseGeocode: (...args: unknown[]) => reverseGeocodeMock(...args),
    getNearbyPresence: (...args: unknown[]) => getNearbyPresenceMock(...args),
  },
}));

vi.mock("../location-chat-action-card", () => ({
  LocationChatActionCard: ({
    model,
    onConfirm,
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
    onDismiss?: () => void;
  }) => (
    <div data-testid="mock-card">
      <h3>{model.title}</h3>
      {model.description ? <p>{model.description}</p> : null}
      {model.status ? <p>{model.status}</p> : null}
      {model.choices?.map((choice) => (
        <div key={choice.id} data-testid={`choice-${choice.id}`}>
          {choice.label}
        </div>
      ))}
      {model.confirmLabel && onConfirm ? (
        <button
          type="button"
          onClick={() =>
            onConfirm(
              { choiceId: model.choiceId ?? "0", durationMinutes: model.duration?.minutes ?? 60 },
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
  ),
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
    expect(screen.getByText("Third Wave Baner")).toBeTruthy();
    expect(screen.queryByText(/private check-in/i)).toBeNull();
    expect(checkInNearbyMock).not.toHaveBeenCalled();

    const checkInBtn = await screen.findByRole("button", { name: "Check in here" });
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
});
