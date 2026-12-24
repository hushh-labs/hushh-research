// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const reverseGeocodeMock = vi.fn();
const listRecipientsMock = vi.fn();
const listCirclesMock = vi.fn();
const executePrivateCheckInMock = vi.fn();

vi.mock("@/lib/one-location/service", () => ({
  OneLocationService: {
    listRecipients: (...args: unknown[]) => listRecipientsMock(...args),
    listCircles: (...args: unknown[]) => listCirclesMock(...args),
    reverseGeocode: (...args: unknown[]) => reverseGeocodeMock(...args),
    getNearbyPresence: vi.fn(async () => ({ presence: null })),
  },
}));

vi.mock("@/lib/one-location/command-private-check-in", () => ({
  executePrivateCheckIn: (...args: unknown[]) => executePrivateCheckInMock(...args),
}));

vi.mock("@/lib/navigation/back-layers", () => ({
  useBackLayer: vi.fn(),
}));

vi.mock("../location-chat-share-picker", () => ({
  LocationChatSharePicker: () => <div data-testid="mock-picker" />,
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
      facts?: Array<{ label: string; value: string }>;
    };
    onConfirm?: (input: { durationMinutes?: number }, event: { nativeEvent: { isTrusted: boolean } }) => void;
    onDismiss?: () => void;
  }) => (
    <div data-testid="mock-card">
      <h3>{model.title}</h3>
      {model.description ? <p>{model.description}</p> : null}
      {model.status ? <p>{model.status}</p> : null}
      {model.facts?.map((f) => (
        <div key={f.label}>
          <span>{f.label}</span>: <span>{f.value}</span>
        </div>
      ))}
      {model.confirmLabel && onConfirm ? (
        <button
          type="button"
          onClick={() => onConfirm({ durationMinutes: 15 }, { nativeEvent: { isTrusted: true } })}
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

describe("Wave 5 Report 12 intelligence", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("validates typed check-in place names against reverse-geocoded GPS addresses", () => {
    expect(checkInPlaceMatchesAddress("Office", "Baner Road, Pune, Maharashtra")).toBe(true);
    expect(checkInPlaceMatchesAddress("Home", "Kothrud, Pune")).toBe(true);
    expect(checkInPlaceMatchesAddress("Third Wave Baner", "Baner Road, Pune, India")).toBe(true);
    expect(checkInPlaceMatchesAddress("Taj Hotel", "Baner Road, Pune, Maharashtra, India")).toBe(false);
    expect(checkInPlaceMatchesAddress("Gateway of India", "Hinjewadi Phase 2, Pune")).toBe(false);
  });

  it("warns and holds PrivateCheckIn before sending when typed place mismatches GPS pin (Bug 2.17)", async () => {
    listRecipientsMock.mockResolvedValue([
      {
        userId: "u-ankit",
        displayName: "Ankit Kumar Singh",
        canReceiveLocation: true,
        keyId: "k1",
        publicKeyJwk: { kty: "EC" },
      },
    ]);
    listCirclesMock.mockResolvedValue([]);
    reverseGeocodeMock.mockResolvedValue({
      formattedAddress: "Baner Road, Pune, Maharashtra",
      name: "Baner Road",
    });
    executePrivateCheckInMock.mockResolvedValue({
      succeededRecipientIds: ["u-ankit"],
      failedRecipientIds: [],
    });

    const transcript = vi.fn();
    render(
      <LocationChatCheckIn
        proposal={{
          id: "checkin-taj-mismatch",
          action: "check_in",
          people: ["Ankit"],
          checkInPlace: "Taj Hotel",
        }}
        ownerId="owner-1"
        token="tok-1"
        capturePoint={async () => ({
          latitude: 18.559,
          longitude: 73.786,
          accuracyM: 12,
          capturedAt: new Date().toISOString(),
          sourcePlatform: "web",
        })}
        renderPoint={() => <div />}
        onChanged={vi.fn()}
        onBack={vi.fn()}
        onConversationText={transcript}
      />,
    );

    // Row 21 (P0): mount-time pre-check flags the Taj Hotel vs Pune mismatch BEFORE Send.
    expect(await screen.findByText("Check your check-in location")).toBeTruthy();
    expect(executePrivateCheckInMock).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(transcript).toHaveBeenCalledWith(
        expect.stringContaining("Baner Road, Pune, Maharashtra"),
      ),
    );

    const confirmAnyway = await screen.findByRole("button", { name: "Send check-in anyway" });
    fireEvent.click(confirmAnyway);
    await waitFor(() => expect(executePrivateCheckInMock).toHaveBeenCalledTimes(1));
  });

  it("reuses a fresh matching precheck GPS fix on Send check-in without forcing a second capture", async () => {
    listRecipientsMock.mockResolvedValue([
      {
        userId: "u-neelesh",
        displayName: "Neelesh Meena",
        canReceiveLocation: true,
        keyId: "k1",
        publicKeyJwk: { kty: "EC" },
      },
    ]);
    listCirclesMock.mockResolvedValue([]);
    reverseGeocodeMock.mockResolvedValue({
      formattedAddress: "1, Sukhdham Enclave Rd, Kota",
      name: "Sukhdham Enclave",
    });
    executePrivateCheckInMock.mockResolvedValue({
      succeededRecipientIds: ["u-neelesh"],
      failedRecipientIds: [],
    });

    const capturePoint = vi.fn(async () => ({
      latitude: 25.1825,
      longitude: 75.8648,
      accuracyM: 12,
      capturedAt: new Date().toISOString(),
      sourcePlatform: "web" as const,
    }));

    render(
      <LocationChatCheckIn
        proposal={{
          id: "checkin-office-match",
          action: "check_in",
          people: ["Neelesh"],
          checkInPlace: "Office",
          durationHours: 0.5,
        }}
        ownerId="owner-1"
        token="tok-1"
        capturePoint={capturePoint}
        renderPoint={() => <div />}
        onChanged={vi.fn()}
        onBack={vi.fn()}
        onConversationText={vi.fn()}
      />,
    );

    await screen.findByText(/1, Sukhdham Enclave Rd, Kota/);
    const callsBeforeTap = capturePoint.mock.calls.length;
    const sendBtn = await screen.findByRole("button", { name: "Send check-in" });
    fireEvent.click(sendBtn);
    await waitFor(() => expect(executePrivateCheckInMock).toHaveBeenCalledTimes(1));
    expect(capturePoint.mock.calls.length).toBe(callsBeforeTap);
  });
});
