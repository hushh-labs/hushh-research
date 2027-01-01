import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import TrustedDevicesPage from "@/components/profile/trusted-devices-page";
import { PUPPY_SETUP, type TrustedDevicesModel } from "@/components/profile/use-trusted-devices-model";

function makeModel(overrides: Partial<TrustedDevicesModel> = {}): TrustedDevicesModel {
  return {
    testPuppyRelay: vi.fn(),
    showPuppyAccess: vi.fn(() => false),
    puppyAccess: {},
    puppyReady: false,
    changingPuppy: null,
    puppyNotice: "",
    pendingPuppyWithdrawal: [],
    pendingPodRevocations: [],
    changePuppyAccess: vi.fn(),
    devices: [],
    confirmation: null,
    busy: false,
    uncertain: false,
    currentBrowserDeviceId: null,
    pruningWeb: false,
    pruneWebConfirmOpen: false,
    pruneNotice: "",
    openPruneWebConfirm: vi.fn(),
    closePruneWebConfirm: vi.fn(),
    confirmPruneWebBrowsers: vi.fn(),
    cancellableVerification: false,
    verificationUnfinished: false,
    revocationConfirmed: false,
    proof: {} as TrustedDevicesModel["proof"],
    loading: false,
    refreshing: false,
    error: "",
    refresh: vi.fn(),
    cancel: vi.fn(),
    choose: vi.fn(),
    confirm: vi.fn(),
    ...overrides,
  };
}

afterEach(() => vi.unstubAllEnvs());

describe("TrustedDevicesPage Puppy pairing guidance", () => {
  it.each([
    ["Puppy is off on this build", "0", true],
    ["the page is used for account recovery", "1", false],
  ])("hides pairing guidance when %s", (_case, enabled, showPuppySetup) => {
    vi.stubEnv("NEXT_PUBLIC_PUPPY_ONE_ENABLED", enabled);
    render(<TrustedDevicesPage model={makeModel()} showPuppySetup={showPuppySetup} />);
    expect(screen.getByText("No trusted devices are connected.")).toBeInTheDocument();
    expect(screen.queryByTestId("puppy-pairing-card")).not.toBeInTheDocument();
  });

  it("shows guided unlinked Puppy pairing below empty state without starting setup timing", () => {
    window.sessionStorage.clear();
    const refresh = vi.fn();
    render(
      <TrustedDevicesPage
        panePresentation
        renderConfirmation={false}
        model={makeModel({ refresh })}
      />,
    );

    expect(screen.getByText("No trusted devices are connected.")).toBeInTheDocument();
    expect(screen.getByTestId("puppy-pairing-card")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Get Puppy One on GitHub" })).toBeInTheDocument();
    expect(screen.getByTestId("puppy-pairing-card")).toHaveTextContent("Choose a local model on your computer");
    expect(screen.getByText("hermes model")).toBeInTheDocument();
    expect(window.sessionStorage.length).toBe(0);

    fireEvent.click(screen.getByRole("button", { name: "Check connection" }));
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("explains local setup, linking and separate approval in the settings summary", () => {
    const steps = PUPPY_SETUP.split("\n");
    expect(steps).toHaveLength(3);
    expect(steps[0]).toContain("hermes model");
    expect(steps[1]).toContain("/hussh-one connect dev");
    expect(steps[1]).toContain("Puppy relay");
    expect(steps[2]).toMatch(/Refresh devices.*Enable Puppy.*Test model/);
  });

  it("shows one connect command when the pod is ready but no Mac is linked", () => {
    render(
      <TrustedDevicesPage
        panePresentation
        renderConfirmation={false}
        model={makeModel({ puppyReady: true })}
      />,
    );
    expect(screen.getAllByText(/\/hussh-one connect/)).toHaveLength(1);
  });

  it("hides pairing guidance when the device list failed to load", () => {
    render(
      <TrustedDevicesPage
        panePresentation
        renderConfirmation={false}
        model={makeModel({ error: "Couldn't load your trusted devices." })}
      />,
    );

    expect(screen.queryByTestId("puppy-pairing-card")).not.toBeInTheDocument();
  });

  it("shows revoked mode when only revoked Macs exist, and hides pairing once an active Mac is linked", () => {
    const { rerender } = render(
      <TrustedDevicesPage
        panePresentation
        renderConfirmation={false}
        model={makeModel({
          devices: [
            {
              device_id: "mac-old",
              device_name: "Old MacBook",
              platform: "macos",
              status: "revoked",
              created_at: 1,
              last_used_at: 1,
            },
          ],
        })}
      />,
    );

    expect(screen.getByTestId("puppy-pairing-card")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Get Puppy One on GitHub" })).not.toBeInTheDocument();

    rerender(
      <TrustedDevicesPage
        panePresentation
        renderConfirmation={false}
        model={makeModel({
          devices: [
            {
              device_id: "mac-live",
              device_name: "Bryan's MacBook",
              platform: "macos",
              status: "active",
              created_at: 1,
              last_used_at: 1,
            },
          ],
        })}
      />,
    );

    expect(screen.queryByTestId("puppy-pairing-card")).not.toBeInTheDocument();
  });

  it("shows Windows and Linux labels and Puppy actions for active non-Mac computers", () => {
    const changePuppyAccess = vi.fn();
    render(
      <TrustedDevicesPage
        panePresentation
        renderConfirmation={false}
        model={makeModel({
          puppyReady: true,
          puppyAccess: { "win-1": false, "lin-1": true },
          showPuppyAccess: () => true,
          changePuppyAccess,
          devices: [
            {
              device_id: "win-1",
              device_name: "Bryan's PC",
              platform: "windows",
              status: "active",
              created_at: 1,
              last_used_at: 1,
            },
            {
              device_id: "lin-1",
              device_name: "Ubuntu Box",
              platform: "linux",
              status: "active",
              created_at: 1,
              last_used_at: 1,
            },
          ],
        })}
      />,
    );

    expect(screen.getByText(/Windows · Trusted/)).toBeInTheDocument();
    expect(screen.getByText(/Linux · Trusted/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Enable Puppy" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Disable Puppy" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Test model" })).toBeInTheDocument();
    expect(screen.queryByTestId("puppy-pairing-card")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Enable Puppy" }));
    expect(changePuppyAccess).toHaveBeenCalledWith("win-1");
  });
});
