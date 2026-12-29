import connectTypography from "@hushh/morphy/ui/connect-type-scale.module.css";
// @vitest-environment jsdom
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocationBus } from "@/lib/one-location/location-bus";

const mocks = vi.hoisted(() => ({
  authUser: { uid: "user-123" } as { uid: string } | null,
  vault: {
    isVaultUnlocked: true,
    vaultKey: "vault-key" as string | null,
    vaultOwnerToken: "vault-owner-token" as string | null,
  },
  loadSavedLocations: vi.fn(),
  addSavedLocation: vi.fn(),
  favoriteSavedLocation: vi.fn(),
  removeSavedLocation: vi.fn(),
  updateSavedLocationAddress: vi.fn(),
  captureCurrentPosition: vi.fn(),
  reverseGeocode: vi.fn(),
  placeDetails: vi.fn(),
  getMapPreferences: vi.fn(),
  updateMapPreferences: vi.fn(),
  toastError: vi.fn(),
  account: { settings: null as { is_paused: boolean } | null },
  resumeUpdates: vi.fn(),
  writeSettings: vi.fn(),
}));

vi.mock("@/lib/location/account-settings", () => ({
  LocationAccountSettingsResource: {
    peek: () => mocks.account,
    write: mocks.writeSettings,
  },
  resumeLocationUpdates: mocks.resumeUpdates,
}));

vi.mock("@/lib/firebase/auth-context", () => ({
  useAuth: () => ({ user: mocks.authUser, userId: mocks.authUser?.uid ?? null }),
}));

vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => mocks.vault,
}));

vi.mock("@/lib/one-location/saved-locations", () => ({
  LOCATION_PKM_DOMAIN: "location",
  DuplicateSavedLocationError: class DuplicateSavedLocationError extends Error {},
  // Real behaviour, not a stub: the modal opens on whatever this returns, and
  // a stub would hide a label being pre-selected over a saved place.
  defaultSavedLocationCategory: (
    existing: ReadonlyArray<{ category: string }> = [],
  ) => {
    const taken = new Set(existing.map((location) => location.category));
    if (!taken.has("home")) return "home";
    if (!taken.has("work")) return "work";
    return "other";
  },
  duplicateSavedLocationMessage: (location: {
    category: string;
    label: string;
  }) => {
    const label =
      location.category === "other" && location.label !== "Other"
        ? `${location.label} (Other)`
        : location.label;
    return `This place is already saved as ${label}. Choose a different place or remove it first.`;
  },
  findDuplicateSavedLocation: (
    locations: Array<{ latitude: number; longitude: number }>,
    candidate: { latitude: number; longitude: number },
  ) =>
    locations.find(
      (location) =>
        location.latitude === candidate.latitude &&
        location.longitude === candidate.longitude,
    ) ?? null,
  loadSavedLocations: mocks.loadSavedLocations,
  addSavedLocation: mocks.addSavedLocation,
  favoriteSavedLocation: mocks.favoriteSavedLocation,
  removeSavedLocation: mocks.removeSavedLocation,
  updateSavedLocationAddress: mocks.updateSavedLocationAddress,
  sortSavedLocationsForDisplay: (locations: Array<Record<string, unknown>>) =>
    locations,
}));

vi.mock("@/lib/one-location/service", () => ({
  OneLocationService: {
    captureCurrentPosition: mocks.captureCurrentPosition,
    reverseGeocode: mocks.reverseGeocode,
    placeDetails: mocks.placeDetails,
    getMapPreferences: mocks.getMapPreferences,
    updateMapPreferences: mocks.updateMapPreferences,
  },
}));

vi.mock("@/components/one-location/onboarding/location-picker-map", () => ({
  LocationPickerMap: ({
    onConfirm,
    onCancel,
    confirmLabel,
    cancelLabel,
  }: {
    onConfirm: (picked: {
      latitude: number;
      longitude: number;
      address: string;
    }) => void;
    onCancel: () => void;
    confirmLabel: string;
    cancelLabel: string;
  }) => (
    <div aria-label="Mock location picker">
      <button
        type="button"
        onClick={() =>
          onConfirm({
            latitude: 28.6139,
            longitude: 77.209,
            address: "Kartavya Path, New Delhi, Delhi 110001, India",
          })
        }
      >
        {confirmLabel}
      </button>
      <button type="button" onClick={onCancel}>
        {cancelLabel}
      </button>
    </div>
  ),
}));

vi.mock("sonner", () => ({
  toast: {
    success: vi.fn(),
    error: mocks.toastError,
  },
}));

import { SavedLocationsSection } from "@/components/one-location/saved-locations-section";
import {
  forgetOneLocationControlPreference,
  readOneLocationControlState,
  updateOneLocationControlState,
} from "@/lib/one-location/location-control-state";
import { DuplicateSavedLocationError } from "@/lib/one-location/saved-locations";
import { stageReservedOfferPrefill } from "@/lib/pkm/reserved-offer";

const HOME = {
  id: "home",
  category: "home",
  label: "Home",
  latitude: 12.9763,
  longitude: 77.5929,
  address: "Kasturba Road, Bengaluru",
  savedAt: "2026-07-26T00:00:00.000Z",
};

// The coordinate + address the mocked LocationPickerMap confirms with, so
// duplicate-gate tests can seed a saved place at the exact pinned entrance.
const PICKED_ENTRANCE_ADDRESS = "Kartavya Path, New Delhi, Delhi 110001, India";
const HOME_AT_PICKED_PIN = {
  ...HOME,
  latitude: 28.6139,
  longitude: 77.209,
  address: PICKED_ENTRANCE_ADDRESS,
};

describe("SavedLocationsSection", () => {
  beforeEach(() => {
    forgetOneLocationControlPreference("user-123");
    mocks.authUser = { uid: "user-123" };
    mocks.vault.isVaultUnlocked = true;
    mocks.vault.vaultKey = "vault-key";
    mocks.vault.vaultOwnerToken = "vault-owner-token";
    mocks.loadSavedLocations.mockReset().mockResolvedValue([HOME]);
    mocks.addSavedLocation.mockReset().mockResolvedValue([HOME]);
    mocks.favoriteSavedLocation.mockReset();
    mocks.removeSavedLocation.mockReset().mockResolvedValue([]);
    mocks.updateSavedLocationAddress.mockReset().mockResolvedValue([HOME]);
    mocks.captureCurrentPosition.mockReset().mockResolvedValue({
      latitude: 12.9763,
      longitude: 77.5929,
      accuracy: 8,
      capturedAt: "2026-07-26T00:00:00.000Z",
    });
    mocks.reverseGeocode.mockReset().mockResolvedValue({
      formattedAddress: "Kasturba Road, Bengaluru",
      name: null,
      countryCode: "IN",
    });
    mocks.placeDetails.mockReset().mockResolvedValue({ categories: ["cafes"] });
    mocks.getMapPreferences.mockReset().mockResolvedValue({
      presenceMode: "ghost",
      rendererConsentVersion: "google-maps-renderer-v1",
      freshnessSeconds: 60,
      markers: [],
    });
    mocks.updateMapPreferences.mockReset().mockResolvedValue({
      presenceMode: "ghost",
      rendererConsentVersion: "google-maps-renderer-v1",
    });
    mocks.toastError.mockReset();
    mocks.account.settings = null;
    mocks.resumeUpdates.mockReset();
    mocks.writeSettings.mockReset();
  });

  afterEach(() => {
    forgetOneLocationControlPreference("user-123");
  });

  it("loads the encrypted saved place into Settings without exposing coordinates", async () => {
    render(<SavedLocationsSection />);

    expect(
      await screen.findByText("Kasturba Road, Bengaluru"),
    ).toBeInTheDocument();
    expect(screen.getByText("Home")).toBeInTheDocument();
    expect(
      screen.queryByText("Encrypted in your vault."),
    ).not.toBeInTheDocument();
    const homeIcon = screen.getByTestId("saved-location-icon-home");
    // Home uses the authored category accent; keep its white glyph paired
    // with a colored background rather than a white foreground surface.
    expect(homeIcon).toHaveStyle({ backgroundColor: "var(--app-accent)" });
    expect(homeIcon.className).toContain("text-white");
    expect(screen.queryByText(/12\.9763|77\.5929/)).not.toBeInTheDocument();
    expect(mocks.loadSavedLocations).toHaveBeenCalledWith({
      userId: "user-123",
      vaultKey: "vault-key",
      vaultOwnerToken: "vault-owner-token",
    });
    expect(mocks.getMapPreferences).toHaveBeenCalledWith("vault-owner-token");
  });

  it("separates check-out saves while keeping existing custom places in favorites", async () => {
    mocks.loadSavedLocations.mockResolvedValue([
      HOME,
      { ...HOME, id: "old-custom", category: "other", label: "Existing gym" },
      { ...HOME, id: "checked-in", category: "other", label: "Coffee shop", savedFrom: "check_in" },
    ]);
    render(<SavedLocationsSection />);
    await screen.findByText("Coffee shop");
    const favorites = within(screen.getByRole("region", { name: "Favorite Places" }));
    const checkedIn = within(screen.getByRole("region", { name: "Checked In Places" }));
    expect(favorites.getByText("Home")).toBeInTheDocument();
    expect(favorites.getByText("Existing gym")).toBeInTheDocument();
    expect(favorites.queryByText("Coffee shop")).toBeNull();
    expect(checkedIn.getByText("Coffee shop")).toBeInTheDocument();
    expect(checkedIn.queryByText("Existing gym")).toBeNull();
    expect(favorites.getByRole("button", { name: "Add place" })).toBeInTheDocument();
    expect(checkedIn.queryByRole("button", { name: "Add place" })).toBeNull();
    fireEvent.click(checkedIn.getByRole("button", { name: /Coffee shop/ }));
    fireEvent.click(checkedIn.getByRole("button", { name: "Remove" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    await waitFor(() => expect(mocks.removeSavedLocation).toHaveBeenCalledWith(
      expect.objectContaining({ id: "checked-in" }),
    ));
  });

  it("fails closed while the vault is locked", async () => {
    mocks.vault.isVaultUnlocked = false;
    mocks.vault.vaultKey = null;
    mocks.vault.vaultOwnerToken = null;

    render(<SavedLocationsSection />);

    expect(
      await screen.findByText(/unlock your vault to view saved places/i),
    ).toBeInTheDocument();
    expect(mocks.loadSavedLocations).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /add place/i })).toBeDisabled();
  });

  it("shows the venue, address and visit date before expansion, then moves it to favorites", async () => {
    const visit = {
      ...HOME,
      id: "visit",
      category: "other",
      label: "Dezzerto, Shop 9, Tower 1, Godrej Gre",
      address: null,
      savedFrom: "check_in",
      checkedInAt: "2026-10-21T12:00:00.000Z",
      placeCategory: "cafes",
    };
    mocks.loadSavedLocations.mockResolvedValue([HOME, visit]);
    mocks.reverseGeocode.mockResolvedValue({ formattedAddress: "Shop 9, Tower 1, Godrej Green Cove, Pune" });
    mocks.favoriteSavedLocation.mockResolvedValue([HOME, { ...visit, placeName: "Dezzerto", savedFrom: undefined }]);
    render(<SavedLocationsSection />);
    const region = await screen.findByRole("region", { name: "Checked In Places" });
    const checkedIn = within(region);
    expect(await checkedIn.findByText("Shop 9, Tower 1, Godrej Green Cove, Pune")).toBeInTheDocument();
    expect(checkedIn.getByText("Dezzerto")).toBeInTheDocument();
    expect(region.querySelector("time")).toHaveAttribute("datetime", visit.checkedInAt);
    expect(region.querySelector("time")).toHaveAttribute("title", expect.stringContaining("Checked in on"));
    expect(region.querySelector("time")?.textContent).toBe(
      new Date(visit.checkedInAt).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }),
    );
    expect(checkedIn.getByTestId("saved-location-icon-other")).toHaveAttribute("data-place-category", "cafes");
    expect(checkedIn.queryByText("Address unavailable")).toBeNull();
    fireEvent.click(checkedIn.getByRole("button", { name: /Dezzerto/ }));
    expect(checkedIn.queryByRole("button", { name: "Edit" })).toBeNull();
    fireEvent.click(checkedIn.getByRole("button", { name: "Add to favorites" }));
    await waitFor(() => expect(mocks.favoriteSavedLocation).toHaveBeenCalledWith({
      context: { userId: "user-123", vaultKey: "vault-key", vaultOwnerToken: "vault-owner-token" },
      id: "visit",
    }));
    await waitFor(() => expect(within(screen.getByRole("region", { name: "Favorite Places" })).getByText("Dezzerto")).toBeInTheDocument());
    expect(checkedIn.queryByText("Dezzerto")).toBeNull();
  });

  it("uses a saved-date label for legacy visits and keeps recovery inside the vault session", async () => {
    let resolveAddress!: (value: { formattedAddress: string }) => void;
    mocks.reverseGeocode.mockReturnValue(new Promise((resolve) => { resolveAddress = resolve; }));
    mocks.loadSavedLocations.mockResolvedValue([{ ...HOME, id: "legacy", category: "other", label: "Cafe, Shop 3, Pune", address: null, savedFrom: "check_in" }]);
    const view = render(<SavedLocationsSection />);
    expect(await screen.findByText("Shop 3, Pune")).toBeInTheDocument();
    expect(view.container.querySelector("time")).toHaveTextContent(/^Saved /);
    await waitFor(() => expect(mocks.reverseGeocode).toHaveBeenCalled());
    mocks.vault.isVaultUnlocked = false;
    mocks.vault.vaultKey = null;
    mocks.vault.vaultOwnerToken = null;
    view.rerender(<SavedLocationsSection />);
    await act(async () => resolveAddress({ formattedAddress: "Private recovered address" }));
    expect(screen.queryByText("Private recovered address")).toBeNull();
    expect(screen.queryByText("Cafe")).toBeNull();
  });

  it("keeps saved visits visible through a background read failure until the vault locks", async () => {
    const visit = {
      ...HOME, id: "saved-visit", category: "other", label: "Old coffee shop",
      placeCategory: "cafes", savedFrom: "check_in", checkedInAt: "2020-01-01T10:00:00Z",
    };
    let rejectRefresh!: (error: Error) => void;
    mocks.loadSavedLocations.mockResolvedValueOnce([{ ...visit }])
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectRefresh = reject; }))
      .mockResolvedValue([{ ...visit }]);
    const view = render(<SavedLocationsSection />);
    expect(await screen.findByText("Old coffee shop")).toBeInTheDocument();
    fireEvent.focus(window);
    await waitFor(() => expect(mocks.loadSavedLocations).toHaveBeenCalledTimes(2));
    try {
      expect(within(screen.getByRole("region", { name: "Checked In Places" }))
        .getByText("Old coffee shop")).toBeInTheDocument();
    } finally {
      await act(async () => rejectRefresh(new Error("offline")));
    }
    expect(within(screen.getByRole("region", { name: "Checked In Places" }))
      .getByText("Old coffee shop")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(mocks.loadSavedLocations).toHaveBeenCalledTimes(3));
    expect(screen.getByText("Old coffee shop")).toBeInTheDocument();
    expect(mocks.removeSavedLocation).not.toHaveBeenCalled();
    mocks.vault.isVaultUnlocked = false;
    mocks.vault.vaultKey = null;
    mocks.vault.vaultOwnerToken = null;
    view.rerender(<SavedLocationsSection />);
    expect(screen.queryByText("Old coffee shop")).toBeNull();
  });

  it("never retains another owner's visits after an unlocked owner switch and failed read", async () => {
    const visit = {
      ...HOME, id: "owner-a-visit", category: "other", label: "Owner A private cafe",
      address: "Owner A private address", placeId: "owner-a-place", savedFrom: "check_in",
    };
    let rejectNewOwnerRead!: (error: Error) => void;
    let newOwnerRead = new Promise<unknown[]>((_resolve, reject) => { rejectNewOwnerRead = reject; });
    mocks.loadSavedLocations.mockImplementation(({ userId }: { userId: string }) =>
      userId === "user-123" ? Promise.resolve([visit]) : newOwnerRead);
    const view = render(<SavedLocationsSection />);
    expect(await screen.findByText("Owner A private cafe")).toBeInTheDocument();
    await waitFor(() => expect(mocks.placeDetails).toHaveBeenCalledTimes(1));

    mocks.authUser = { uid: "user-b" };
    mocks.vault.vaultKey = "owner-b-key";
    mocks.vault.vaultOwnerToken = "owner-b-token";
    view.rerender(<SavedLocationsSection />);
    await waitFor(() => expect(mocks.loadSavedLocations).toHaveBeenCalledWith({
      userId: "user-b", vaultKey: "owner-b-key", vaultOwnerToken: "owner-b-token",
    }));
    try {
      expect(screen.queryByText("Owner A private cafe")).toBeNull();
      expect(screen.queryByText("Owner A private address")).toBeNull();
    } finally {
      await act(async () => rejectNewOwnerRead(new Error("offline")));
    }
    expect(screen.queryByText("Owner A private cafe")).toBeNull();
    expect(screen.queryByText("Owner A private address")).toBeNull();
    expect(mocks.placeDetails).not.toHaveBeenCalledWith({
      vaultOwnerToken: "owner-b-token", placeId: "owner-a-place",
    });
    newOwnerRead = Promise.resolve([{ ...HOME, id: "owner-b-home", address: "Owner B private address" }]);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Owner B private address")).toBeInTheDocument();
    expect(screen.queryByText("Owner A private cafe")).toBeNull();
  });

  it("retries unavailable legacy category metadata after reconnect without rewriting the saved place", async () => {
    const visit = {
      ...HOME, id: "legacy-venue", category: "other", label: "Coffee shop",
      placeId: "venue-1", savedFrom: "check_in",
    };
    mocks.loadSavedLocations.mockImplementation(async () => [{ ...visit }]);
    mocks.placeDetails.mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue({ categories: ["cafes"] });
    render(<SavedLocationsSection />);
    await waitFor(() => expect(mocks.placeDetails).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId("saved-location-icon-other")).not.toHaveAttribute("data-place-category");
    fireEvent(window, new Event("online"));
    await waitFor(() => expect(screen.getByTestId("saved-location-icon-other"))
      .toHaveAttribute("data-place-category", "cafes"));
    expect(mocks.placeDetails).toHaveBeenCalledTimes(2);
    fireEvent.focus(window);
    await waitFor(() => expect(mocks.loadSavedLocations).toHaveBeenCalledTimes(3));
    expect(mocks.placeDetails).toHaveBeenCalledTimes(2);
    expect(mocks.addSavedLocation).not.toHaveBeenCalled();
    expect(mocks.updateSavedLocationAddress).not.toHaveBeenCalled();
  });

  it("resolves a legacy check-in category by place ID without changing the saved record", async () => {
    const legacyPlace = {
      ...HOME, id: "legacy-venue", category: "other", label: "Cafe", placeId: "venue-1", savedFrom: "check_in",
    };
    mocks.loadSavedLocations.mockResolvedValue([{ ...legacyPlace }]);
    render(<SavedLocationsSection />);
    await waitFor(() => expect(screen.getByTestId("saved-location-icon-other"))
      .toHaveAttribute("data-place-category", "cafes"));
    expect(mocks.placeDetails).toHaveBeenCalledWith({ vaultOwnerToken: "vault-owner-token", placeId: "venue-1" });
    expect(mocks.addSavedLocation).not.toHaveBeenCalled();
    expect(mocks.updateSavedLocationAddress).not.toHaveBeenCalled();
    mocks.loadSavedLocations.mockResolvedValue([{ ...legacyPlace }]);
    fireEvent.focus(window);
    await waitFor(() => expect(mocks.loadSavedLocations).toHaveBeenCalledTimes(2));
    expect(mocks.placeDetails).toHaveBeenCalledTimes(1);
  });

  it("discards late legacy category metadata when the vault locks", async () => {
    let resolveCategory!: (value: { categories: string[] }) => void;
    mocks.placeDetails.mockReturnValue(new Promise((resolve) => { resolveCategory = resolve; }));
    mocks.loadSavedLocations.mockResolvedValue([{
      ...HOME, id: "legacy-venue", category: "other", placeId: "venue-1", savedFrom: "check_in",
    }]);
    const view = render(<SavedLocationsSection />);
    await waitFor(() => expect(mocks.placeDetails).toHaveBeenCalled());
    mocks.vault.isVaultUnlocked = false;
    mocks.vault.vaultKey = null;
    mocks.vault.vaultOwnerToken = null;
    view.rerender(<SavedLocationsSection />);
    await act(async () => resolveCategory({ categories: ["cafes"] }));
    expect(screen.queryByTestId("saved-location-icon-other")).toBeNull();
    expect(screen.getByText(/unlock your vault to view saved places/i)).toBeInTheDocument();
  });

  it("retries a legacy address after reconnecting and exposes manual recovery on failure", async () => {
    const visit = { ...HOME, id: "legacy", category: "other", label: "Cafe, Shop 3, Pune", address: null, savedFrom: "check_in" };
    mocks.loadSavedLocations.mockImplementation(async () => [{ ...visit }]);
    mocks.reverseGeocode.mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ formattedAddress: "Shop 3, Full street, Pune" });
    render(<SavedLocationsSection />);
    fireEvent.click(await screen.findByRole("button", { name: /Cafe/ }));
    expect(await screen.findByRole("button", { name: "Find address" })).toBeInTheDocument();
    fireEvent(window, new Event("online"));
    expect(await screen.findByText("Shop 3, Full street, Pune")).toBeInTheDocument();
  });

  it("does not request device location while Location is paused", async () => {
    updateOneLocationControlState("user-123", (current) => ({
      ...current,
      paused: true,
    }));

    render(<SavedLocationsSection />);

    await screen.findByText("Kasturba Road, Bengaluru");
    expect(screen.getByRole("button", { name: /add place/i })).toBeDisabled();
    expect(screen.getByText(/location updates are paused.*resume to add a place/i)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    expect(screen.getByRole("button", { name: /add place/i })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Resume" })).toBeNull();
    expect(readOneLocationControlState("user-123")).toMatchObject({
      paused: false, selfPreviewEnabled: false,
    });
    expect(mocks.resumeUpdates).not.toHaveBeenCalled();
    expect(mocks.captureCurrentPosition).not.toHaveBeenCalled();
    expect(mocks.addSavedLocation).not.toHaveBeenCalled();
  });

  it("keeps Add disabled until a timed pause successfully resumes", async () => {
    updateOneLocationControlState("user-123", (current) => ({ ...current, paused: true }));
    mocks.account.settings = { is_paused: true };
    mocks.resumeUpdates.mockRejectedValueOnce(new Error("Offline")).mockResolvedValueOnce({ is_paused: false });
    render(<SavedLocationsSection />);
    const resume = await screen.findByRole("button", { name: "Resume" });
    fireEvent.click(resume);
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalled());
    expect(mocks.resumeUpdates).toHaveBeenCalledWith("vault-owner-token");
    expect(mocks.writeSettings).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Add place" })).toBeDisabled();
    fireEvent.click(resume);
    await waitFor(() => expect(screen.getByRole("button", { name: "Add place" })).toBeEnabled());
    expect(mocks.writeSettings).toHaveBeenCalledWith("user-123", { is_paused: false });
    expect(mocks.captureCurrentPosition).not.toHaveBeenCalled();
  });

  it("discards the pin immediately on Skip and never saves the suggested Home", async () => {
    mocks.loadSavedLocations.mockResolvedValue([]);
    let finishLookup!: (place: { formattedAddress: string }) => void;
    mocks.reverseGeocode.mockReturnValueOnce(new Promise(resolve => { finishLookup = resolve; }));
    render(<SavedLocationsSection />);
    await screen.findByText(/no places yet/i);
    const add = screen.getByRole("button", { name: "Add place" });
    fireEvent.click(add);
    fireEvent.click(await screen.findByRole("button", { name: "Skip for now" }));
    expect(add).toBeEnabled();
    expect(mocks.addSavedLocation).not.toHaveBeenCalled();

    fireEvent.click(add);
    fireEvent.click(await screen.findByRole("button", { name: "Confirm pin" }));
    await act(async () => finishLookup({ formattedAddress: "Old address" }));
    expect(screen.getByRole("button", { name: "Home" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByLabelText("Address")).toHaveValue(PICKED_ENTRANCE_ADDRESS);
    fireEvent.click(screen.getByRole("button", { name: "Skip for now" }));
    expect(screen.queryByTestId("save-location-modal")).toBeNull();
    expect(mocks.addSavedLocation).not.toHaveBeenCalled();
  });

  it("activates the shared toggle as soon as Add place captures a location", async () => {
    render(<SavedLocationsSection />);
    await screen.findByText("Kasturba Road, Bengaluru");
    expect(readOneLocationControlState("user-123").selfPreviewEnabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: /add place/i }));
    await screen.findByTestId("save-location-modal");
    expect(readOneLocationControlState("user-123").selfPreviewEnabled).toBe(true);
    expect(mocks.captureCurrentPosition).toHaveBeenCalledTimes(1);
    expect(mocks.addSavedLocation).not.toHaveBeenCalled();
  });

  it("re-captures before Add place when the held position is too old to save (#11252)", async () => {
    updateOneLocationControlState("user-123", (current) => ({ ...current, selfPreviewEnabled: true }));
    const held = (capturedAt: string) => vi.spyOn(LocationBus, "getState").mockReturnValue({
      ...LocationBus.getState(),
      permission: "granted",
      snapshot: { latitude: 1, longitude: 2, accuracyM: 5, capturedAt, sourcePlatform: "web" },
    } as ReturnType<typeof LocationBus.getState>);
    const stale = held(new Date(Date.now() - 30 * 60_000).toISOString());
    try {
      render(<SavedLocationsSection />);
      await screen.findByText("Kasturba Road, Bengaluru");
      fireEvent.click(screen.getByRole("button", { name: /add place/i }));
      await screen.findByTestId("save-location-modal");
      expect(mocks.captureCurrentPosition).toHaveBeenCalledTimes(1);
    } finally {
      stale.mockRestore();
    }
  });

  it("discards a saved-place capture when Location is paused in flight", async () => {
    let resolveCapture: (point: {
      latitude: number;
      longitude: number;
      accuracy: number;
      capturedAt: string;
    }) => void = () => undefined;
    mocks.captureCurrentPosition.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveCapture = resolve;
      }),
    );

    render(<SavedLocationsSection />);
    await screen.findByText("Kasturba Road, Bengaluru");
    fireEvent.click(screen.getByRole("button", { name: /add place/i }));
    await waitFor(() =>
      expect(mocks.captureCurrentPosition).toHaveBeenCalled(),
    );

    await act(async () => {
      updateOneLocationControlState("user-123", (current) => ({
        ...current,
        paused: true,
      }));
      resolveCapture({
        latitude: 12.9763,
        longitude: 77.5929,
        accuracy: 8,
        capturedAt: "2026-07-26T00:00:00.000Z",
      });
      await Promise.resolve();
    });

    expect(screen.queryByTestId("save-location-modal")).not.toBeInTheDocument();
    expect(mocks.reverseGeocode).not.toHaveBeenCalled();
  });

  it("does not rehydrate decrypted places when a pending load settles after lock", async () => {
    let resolveLoad: (locations: (typeof HOME)[]) => void = () => undefined;
    mocks.loadSavedLocations.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveLoad = resolve;
      }),
    );
    const { rerender } = render(<SavedLocationsSection />);

    mocks.vault.isVaultUnlocked = false;
    mocks.vault.vaultKey = null;
    mocks.vault.vaultOwnerToken = null;
    rerender(<SavedLocationsSection />);
    resolveLoad([HOME]);

    expect(
      await screen.findByText(/unlock your vault to view saved places/i),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(
        screen.queryByText("Kasturba Road, Bengaluru"),
      ).not.toBeInTheDocument(),
    );
  });

  it("captures, resolves, and saves a new place through encrypted PKM", async () => {
    mocks.loadSavedLocations.mockResolvedValueOnce([]);
    render(<SavedLocationsSection />);
    await screen.findByText(/no places yet/i);

    fireEvent.click(screen.getByRole("button", { name: /add place/i }));
    expect(
      await screen.findByRole("dialog", {
        name: /pin your entrance|before google maps opens/i,
      }),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(mocks.reverseGeocode).toHaveBeenCalledWith({
        vaultOwnerToken: "vault-owner-token",
        lat: 12.9763,
        lng: 77.5929,
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Confirm pin" }));
    expect(
      await screen.findByRole("heading", { name: "Address details" }),
    ).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/House or flat/), {
      target: { value: "Flat 4B, Tower 2" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Home" }));
    fireEvent.click(screen.getByRole("button", { name: /save location/i }));

    await waitFor(() =>
      expect(mocks.addSavedLocation).toHaveBeenCalledWith({
        context: {
          userId: "user-123",
          vaultKey: "vault-key",
          vaultOwnerToken: "vault-owner-token",
        },
        input: {
          category: "home",
          label: "",
          latitude: 28.6139,
          longitude: 77.209,
          // buildSavedLocationAddress folds the entrance details into the
          // pinned map address (postal code already present, so not repeated).
          address: `Flat 4B, Tower 2, ${PICKED_ENTRANCE_ADDRESS}`,
          // Stored alongside so a later edit rebuilds this line from its
          // parts. Composing on top of the composed result is what made an
          // edited address grow its own entrance details a second time.
          addressBase: PICKED_ENTRANCE_ADDRESS,
          addressDetails: {
            houseOrFlat: "Flat 4B, Tower 2",
            buildingColor: "",
            landmark: "",
            postalCode: "110001",
          },
        },
      }),
    );

    // QA: "confirm pin karke bhi agar main apna address save kar rahi hun, aur
    // main screen par ja rahi hun, wahan toggle off kyun dikha raha hai?"
    //
    // The header switch reads `selfPreviewEnabled || nearbyPresenceActive ||
    // grants`. Saving a place went through none of those, so someone who had
    // just granted permission, dragged a pin onto their own door and named it
    // Home was shown "Location off" on the very next screen. Confirming a pin
    // is the person saying where they are; the control has to agree.
    await waitFor(() =>
      expect(readOneLocationControlState("user-123").selfPreviewEnabled).toBe(
        true,
      ),
    );
  });

  it("opens the add sheet from a chat offer's in-memory prefill and saves with its own writer", async () => {
    // "Add as Work in Location" from chat: the category arrives in memory only;
    // the owner still pins the place and saves it here.
    mocks.loadSavedLocations.mockResolvedValueOnce([]);
    stageReservedOfferPrefill({
      ownerUserId: "user-123",
      ownerFeature: "location",
      prefill: { kind: "location_saved_place", category: "work", label: "" },
    });
    render(<SavedLocationsSection />);
    await waitFor(() => expect(mocks.captureCurrentPosition).toHaveBeenCalledTimes(1));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm pin" }));
    await screen.findByRole("heading", { name: "Address details" });
    // Without the offer a first place opens on Home (negative control above).
    expect(screen.getByRole("button", { name: "Work" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Home" })).toHaveAttribute("aria-pressed", "false");
    fireEvent.change(screen.getByLabelText(/House or flat/), { target: { value: "Floor 3" } });
    fireEvent.click(screen.getByRole("button", { name: /save location/i }));
    await waitFor(() =>
      expect(mocks.addSavedLocation).toHaveBeenCalledWith(
        expect.objectContaining({ input: expect.objectContaining({ category: "work" }) }),
      ),
    );
  });

  it("opens no add sheet when no offer is waiting (negative control)", async () => {
    mocks.loadSavedLocations.mockResolvedValueOnce([]);
    render(<SavedLocationsSection />);
    await screen.findByText(/no places yet/i);
    expect(mocks.captureCurrentPosition).not.toHaveBeenCalled();
  });

  it("cannot turn the preview on while Location is paused", async () => {
    // The preview flag is the ONLY thing the save writes, and pause outranks
    // it. Someone who paused Location is told to resume it first, so no place
    // is saved and nothing flips the header switch back on behind them.
    mocks.loadSavedLocations.mockResolvedValueOnce([]);
    render(<SavedLocationsSection />);
    await screen.findByText(/no places yet/i);

    updateOneLocationControlState("user-123", (current) => ({
      ...current,
      paused: true,
    }));

    fireEvent.click(screen.getByRole("button", { name: /add place/i }));

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        "Resume Location before adding a saved place.", { className: connectTypography.toast },
      ),
    );
    expect(mocks.addSavedLocation).not.toHaveBeenCalled();
    expect(readOneLocationControlState("user-123").selfPreviewEnabled).toBe(
      false,
    );
  });

  it("reminds the owner and blocks a duplicate category before persistence", async () => {
    mocks.loadSavedLocations.mockResolvedValueOnce([HOME_AT_PICKED_PIN]);
    render(<SavedLocationsSection />);
    await screen.findByText(PICKED_ENTRANCE_ADDRESS);

    fireEvent.click(screen.getByRole("button", { name: /add place/i }));
    expect(
      await screen.findByRole("dialog", {
        name: /pin your entrance|before google maps opens/i,
      }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Confirm pin" }));
    await screen.findByRole("heading", { name: "Address details" });

    fireEvent.change(screen.getByLabelText(/House or flat/), {
      target: { value: "Flat 4B" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Work" }));
    fireEvent.click(screen.getByRole("button", { name: /save location/i }));

    expect(mocks.addSavedLocation).not.toHaveBeenCalled();
    expect(mocks.toastError).toHaveBeenCalledWith(
      "This place is already saved as Home. Choose a different place or remove it first.", { className: connectTypography.toast },
    );
    expect(screen.getByTestId("save-location-error")).toHaveTextContent(
      "This place is already saved as Home. Choose a different place or remove it first.",
    );
    expect(
      screen.getByRole("dialog", { name: "Address details" }),
    ).toBeInTheDocument();
  });

  it("surfaces a duplicate discovered from a newer encrypted state", async () => {
    mocks.loadSavedLocations.mockResolvedValueOnce([]);
    mocks.addSavedLocation.mockRejectedValueOnce(
      new DuplicateSavedLocationError(
        "This place is already saved as Home. Choose a different place or remove it first.",
      ),
    );
    render(<SavedLocationsSection />);
    await screen.findByText(/no places yet/i);

    fireEvent.click(screen.getByRole("button", { name: /add place/i }));
    await screen.findByRole("dialog", {
      name: /pin your entrance|before google maps opens/i,
    });
    fireEvent.click(screen.getByRole("button", { name: "Confirm pin" }));
    await screen.findByRole("heading", { name: "Address details" });

    fireEvent.change(screen.getByLabelText(/House or flat/), {
      target: { value: "Flat 4B" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Work" }));
    fireEvent.click(screen.getByRole("button", { name: /save location/i }));

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        "This place is already saved as Home. Choose a different place or remove it first.", { className: connectTypography.toast },
      ),
    );
    expect(screen.getByTestId("save-location-error")).toHaveTextContent(
      "This place is already saved as Home. Choose a different place or remove it first.",
    );
    expect(
      screen.getByRole("dialog", { name: "Address details" }),
    ).toBeInTheDocument();

    // Editing an input clears the inline save error banner.
    fireEvent.change(screen.getByLabelText(/Name it/i), {
      target: { value: "Office HQ" },
    });
    expect(screen.queryByTestId("save-location-error")).not.toBeInTheDocument();
  });

  it("renders the inline permission recovery card instead of a dead-end toast when Add place is blocked", async () => {
    const denied = new Error("Location permission was not granted.");
    denied.name = "LocationPermissionDeniedError";
    mocks.captureCurrentPosition.mockRejectedValueOnce(denied);

    render(<SavedLocationsSection />);
    await screen.findByText("Kasturba Road, Bengaluru");

    fireEvent.click(screen.getByRole("button", { name: /add place/i }));

    expect(
      await screen.findByTestId("location-permission-recovery"),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("location-permission-recovery-steps").querySelectorAll("li"),
    ).toHaveLength(3);
    expect(mocks.toastError).not.toHaveBeenCalled();

    // Retrying from the recovery card invokes capture again and clears recovery on success.
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(await screen.findByTestId("save-location-modal")).toBeInTheDocument();
    expect(screen.queryByTestId("location-permission-recovery")).not.toBeInTheDocument();
  });

  it("scrolls an expanded saved place row into view and leaves bottom clearance above the Talk bar", async () => {
    const scrollIntoView = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      writable: true,
      value: scrollIntoView,
    });

    render(<SavedLocationsSection />);
    await screen.findByText("Kasturba Road, Bengaluru");
    expect(screen.getByTestId("settings-saved-locations").className).toContain("pb-24");

    fireEvent.click(screen.getByRole("button", { name: /Home/ }));

    expect(scrollIntoView).toHaveBeenCalledWith({
      block: "nearest",
      behavior: "smooth",
    });
  });

  it.each([["Home", true], ["Hom", false]])("deletes %j from chat without asking only on its exact name", async (name, runs) => {
    render(<SavedLocationsSection initialDeletePlaceLabel={name} deleteWithoutAsking />);
    if (runs) await waitFor(() => expect(mocks.removeSavedLocation).toHaveBeenCalledOnce());
    else {
      expect(await screen.findByRole("button", { name: "Delete" })).toBeTruthy();
      expect(mocks.removeSavedLocation).not.toHaveBeenCalled();
    }
  });

  it("removes the encrypted place from Settings", async () => {
    render(<SavedLocationsSection />);
    await screen.findByText("Kasturba Road, Bengaluru");

    // Edit and Remove now live inside the row, behind its disclosure arrow --
    // they were crowding every row for the two moments a year anyone needs
    // them, and the address had no room left to be read.
    fireEvent.click(screen.getByRole("button", { name: /Home/ }));
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));

    await waitFor(() =>
      expect(mocks.removeSavedLocation).toHaveBeenCalledWith({
        context: {
          userId: "user-123",
          vaultKey: "vault-key",
          vaultOwnerToken: "vault-owner-token",
        },
        id: "home",
      }),
    );
  });

  it("reuses the already-captured LocationBus position on Add place without re-capturing", async () => {
    updateOneLocationControlState("user-123", (current) => ({
      ...current,
      selfPreviewEnabled: true,
    }));
    const busSpy = vi.spyOn(LocationBus, "getState").mockReturnValue({
      status: "ready",
      permission: "granted",
      snapshot: {
        latitude: 25.1825,
        longitude: 75.8648,
        accuracyM: 12,
        // Fresh by construction: only a position under the fresh bound is reused.
        capturedAt: new Date().toISOString(),
        sourcePlatform: "web",
      },
      error: null,
      snapshotOrigin: "fresh",
    });
    try {
      render(<SavedLocationsSection />);
      await screen.findByText("Kasturba Road, Bengaluru");
      fireEvent.click(screen.getByRole("button", { name: /add place/i }));
      expect(await screen.findByTestId("save-location-modal")).toBeInTheDocument();
      expect(mocks.captureCurrentPosition).not.toHaveBeenCalled();
    } finally {
      busSpy.mockRestore();
    }
  });

  it("sets a descriptive aria-label including address, status, and visit date on saved place row buttons", async () => {
    const visit = {
      ...HOME,
      id: "visit-a11y",
      category: "other" as const,
      label: "Corner Roasters",
      address: null,
      savedFrom: "check_in" as const,
      checkedInAt: "2026-10-21T12:00:00.000Z",
    };
    mocks.loadSavedLocations.mockResolvedValue([HOME, visit]);
    mocks.reverseGeocode.mockResolvedValue({ formattedAddress: null });
    render(<SavedLocationsSection />);
    await screen.findByText("Kasturba Road, Bengaluru");
    const homeButton = screen.getByRole("button", { name: "Home, Kasturba Road, Bengaluru" });
    expect(homeButton).toHaveAttribute("aria-label", "Home, Kasturba Road, Bengaluru");
    expect(homeButton).toHaveAttribute("aria-expanded", "false");
    const expectedDate = new Date(visit.checkedInAt).toLocaleDateString(undefined, {
      day: "numeric",
      month: "short",
      year: "numeric",
    });
    const visitButton = await screen.findByRole("button", {
      name: `Corner Roasters, Address unavailable, ${expectedDate}`,
    });
    expect(visitButton).toHaveAttribute(
      "aria-label",
      `Corner Roasters, Address unavailable, ${expectedDate}`,
    );
  });

  it("offers a Check in CTA in empty Checked In Places and uses destructive styling on Delete confirm", async () => {
    mocks.loadSavedLocations.mockResolvedValue([HOME]);
    render(<SavedLocationsSection />);

    await screen.findByText("Kasturba Road, Bengaluru");
    const checkInLink = screen.getByTestId("saved-locations-empty-check-in");
    expect(checkInLink).toHaveAttribute("href", "/one/location/check-in");

    fireEvent.click(
      screen.getByRole("button", { name: "Home, Kasturba Road, Bengaluru" }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
    const confirmButton = await screen.findByRole("button", {
      name: "Delete",
      hidden: true,
    });
    expect(confirmButton.className).toMatch(/destructive/i);
  });

  it("clears saved places search query when locations drop below 3 and on vault reset", async () => {
    const work = {
      ...HOME,
      id: "work",
      category: "work" as const,
      label: "Work",
      address: "MG Road, Bengaluru",
    };
    const gym = {
      ...HOME,
      id: "gym",
      category: "other" as const,
      label: "Peak Gym",
      address: "Indiranagar, Bengaluru",
    };
    mocks.loadSavedLocations.mockResolvedValue([HOME, work, gym]);
    mocks.removeSavedLocation.mockResolvedValueOnce([HOME, work]);

    const { rerender } = render(<SavedLocationsSection />);
    await screen.findByText("Peak Gym");

    const searchInput = screen.getByTestId("saved-locations-search");
    fireEvent.change(searchInput, { target: { value: "Peak Gym" } });
    expect(screen.getByText("Peak Gym")).toBeInTheDocument();
    expect(screen.queryByText("Kasturba Road, Bengaluru")).toBeNull();

    // Deleting the 3rd place drops count below 3: search hides AND remaining places appear.
    fireEvent.click(
      screen.getByRole("button", { name: "Peak Gym, Indiranagar, Bengaluru" }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Delete", hidden: true }),
    );

    await waitFor(() =>
      expect(screen.queryByTestId("saved-locations-search")).toBeNull(),
    );
    expect(
      await screen.findByText("Kasturba Road, Bengaluru"),
    ).toBeInTheDocument();
    expect(screen.getByText("MG Road, Bengaluru")).toBeInTheDocument();

    // Resetting the vault clears any active search query when unlocking again.
    mocks.loadSavedLocations.mockResolvedValue([HOME, work, gym]);
    mocks.vault = {
      isVaultUnlocked: false,
      vaultKey: null,
      vaultOwnerToken: null,
    };
    rerender(<SavedLocationsSection />);
    mocks.vault = {
      isVaultUnlocked: true,
      vaultKey: "vault-key-2",
      vaultOwnerToken: "vault-owner-token-2",
    };
    rerender(<SavedLocationsSection />);
    const reopenedSearch = await screen.findByTestId("saved-locations-search");
    expect(reopenedSearch).toHaveValue("");
    fireEvent.change(reopenedSearch, { target: { value: "MG Road" } });
    expect(screen.queryByText("Kasturba Road, Bengaluru")).toBeNull();

    mocks.vault = {
      isVaultUnlocked: false,
      vaultKey: null,
      vaultOwnerToken: null,
    };
    rerender(<SavedLocationsSection />);
    mocks.vault = {
      isVaultUnlocked: true,
      vaultKey: "vault-key-3",
      vaultOwnerToken: "vault-owner-token-3",
    };
    rerender(<SavedLocationsSection />);
    expect(await screen.findByTestId("saved-locations-search")).toHaveValue("");
    expect(
      await screen.findByText("Kasturba Road, Bengaluru"),
    ).toBeInTheDocument();
  });

  it("shows Home, Work, and Custom place quick presets without the Palace typo", async () => {
    mocks.loadSavedLocations.mockResolvedValue([]);
    render(<SavedLocationsSection />);

    const presets = await screen.findByTestId("saved-locations-quick-presets");
    expect(presets.textContent).toContain("+ Home");
    expect(presets.textContent).toContain("+ Work");
    expect(presets.textContent).toContain("+ Custom place");
    expect(presets.textContent).not.toContain("Palace");
  });
});
