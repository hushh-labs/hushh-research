import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  auth: { userId: "owner-a" as string | null },
  getState: vi.fn(),
  stopEmergencySos: vi.fn(),
  toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ userId: mocks.auth.userId }) }));
vi.mock("@/lib/vault/vault-context", () => ({ useVault: () => ({ vaultOwnerToken: "vault-token" }) }));
vi.mock("@/lib/location/sharing-state", () => ({
  useLocationSharingState: () => ({ os: "granted", appEnabled: true }),
}));
vi.mock("@hushh/morphy/ui/morphy", () => ({ morphyToast: mocks.toast }));
vi.mock("@/lib/one-location/service", () => ({
  OneLocationService: { getState: mocks.getState, stopEmergencySos: mocks.stopEmergencySos },
}));

import { SaveMySoul } from "@/components/location/sos/save-my-soul";
import { saveSosIncident } from "@/lib/one-location/sos-incident";

const EMPTY_STATE = {
  ownerGrants: [],
  recipientGrants: [],
  requests: [],
  emergencyContacts: [],
};

describe("SaveMySoul stop", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    mocks.auth.userId = "owner-a";
    mocks.getState.mockResolvedValue(EMPTY_STATE);
    saveSosIncident({
      grantIds: ["grant-1", "grant-2"],
      startedAt: new Date().toISOString(),
      ownerUserId: "owner-a",
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("drops a stop result that lands after an A to B to A account switch", async () => {
    let finish: (value: unknown) => void = () => {};
    mocks.stopEmergencySos.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const view = render(<SaveMySoul />);
    fireEvent.click(await screen.findByTestId("sos-stop"));

    mocks.auth.userId = "owner-b";
    view.rerender(<SaveMySoul />);
    mocks.auth.userId = "owner-a";
    view.rerender(<SaveMySoul />);

    await act(async () => finish({ revokedGrantIds: ["grant-1", "grant-2"] }));
    expect(mocks.toast.success).not.toHaveBeenCalled();
    expect(mocks.toast.warning).not.toHaveBeenCalled();
  });

  it("confirms unmatched grants from a direct state read", async () => {
    mocks.stopEmergencySos.mockResolvedValue({ revokedGrantIds: ["grant-1"] });
    render(<SaveMySoul />);
    fireEvent.click(await screen.findByTestId("sos-stop"));

    await waitFor(() => expect(mocks.toast.success).toHaveBeenCalledWith("SMS alert stopped. Your live location is no longer shared."));
    expect(mocks.toast.warning).not.toHaveBeenCalled();
  });
});
