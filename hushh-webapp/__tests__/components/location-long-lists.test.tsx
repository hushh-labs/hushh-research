import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LocationCircles } from "@/components/location/circles/location-circles";
import { PlaceRatings } from "@/components/location/ratings/place-ratings";
import type {
  OneLocationCircleSummary,
  OneLocationPlaceRating,
  OneLocationRateableVisit,
} from "@/lib/one-location/types";

const mockService = vi.hoisted(() => ({
  listCircles: vi.fn(),
  listNamedCircleMemberInvites: vi.fn(),
  listPlaceRatings: vi.fn(),
  listRateableVisits: vi.fn(),
}));

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ userId: "owner-1" }) }));
vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => ({ vaultOwnerToken: "vot-token" }),
}));
vi.mock("@/lib/one-location/nearby-check-in-availability", () => ({
  isOneLocationNearbyCheckInAvailable: () => true,
}));
vi.mock("@/lib/one-location/one-location-state-resource", () => ({
  OneLocationStateResource: { readPresentation: () => null },
}));
vi.mock("@/lib/one-location/service", () => ({
  OneLocationService: mockService,
}));
vi.mock("@/lib/one-voice/session-store", () => ({
  useVoiceToolEffects: vi.fn(),
}));
vi.mock("@/lib/finance/actions/voice-surface-metadata", () => ({
  usePublishVoiceSurfaceMetadata: vi.fn(),
}));

beforeEach(() => {
  vi.clearAllMocks();
  mockService.listNamedCircleMemberInvites.mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
});

describe("Location circles and ratings long-list pagination", () => {
  it("pages LocationCircles 20 rows at a time via LongListEnd", async () => {
    const circles: OneLocationCircleSummary[] = Array.from({ length: 35 }, (_, index) => ({
      id: `circle-${index + 1}`,
      name: `Circle ${String(index + 1).padStart(2, "0")}`,
      kind: "friends",
      role: index < 10 ? "owner" : "member",
      memberCount: 2,
      activeMemberCount: 2,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    })) as OneLocationCircleSummary[];
    mockService.listCircles.mockResolvedValue(circles);

    render(<LocationCircles />);

    const list = await screen.findByTestId("circle-list");
    expect(within(list).getAllByTestId("circle-row")).toHaveLength(20);
    expect(screen.getByTestId("long-list-end")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    expect(within(list).getAllByTestId("circle-row")).toHaveLength(35);
    expect(screen.queryByTestId("long-list-end")).toBeNull();
  });

  it("pages both rateable visits and place ratings 20 rows at a time via LongListEnd", async () => {
    const visits: OneLocationRateableVisit[] = Array.from({ length: 35 }, (_, index) => ({
      visitId: `visit-${index + 1}`,
      placeId: `place-v-${index + 1}`,
      placeLabel: `Visit Cafe ${index + 1}`,
    })) as OneLocationRateableVisit[];
    const ratings: OneLocationPlaceRating[] = Array.from({ length: 35 }, (_, index) => ({
      id: `rating-${index + 1}`,
      placeId: `place-r-${index + 1}`,
      placeLabel: `Rated Park ${index + 1}`,
      rating: 5,
      countsTowardAverage: true,
      createdAt: "2026-10-10T10:00:00Z",
    })) as OneLocationPlaceRating[];
    mockService.listRateableVisits.mockResolvedValue(visits);
    mockService.listPlaceRatings.mockResolvedValue(ratings);

    render(<PlaceRatings />);

    const visitsBox = await screen.findByTestId("rateable-visits");
    const ratingsList = screen.getByTestId("place-ratings");

    expect(within(visitsBox).getAllByText(/^How was Visit Cafe /)).toHaveLength(20);
    expect(within(ratingsList).getAllByTestId("place-rating")).toHaveLength(20);

    fireEvent.click(within(visitsBox).getByRole("button", { name: "Show more" }));
    expect(within(visitsBox).getAllByText(/^How was Visit Cafe /)).toHaveLength(35);
    expect(within(visitsBox).queryByTestId("long-list-end")).toBeNull();

    // The remaining LongListEnd belongs to the ratings list.
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    expect(within(ratingsList).getAllByTestId("place-rating")).toHaveLength(35);
    expect(screen.queryByTestId("long-list-end")).toBeNull();
  });
});
