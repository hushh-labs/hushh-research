import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import TrustedDevicesPage from "@/components/profile/trusted-devices-page";
import type { TrustedDevicesModel } from "@/components/profile/use-trusted-devices-model";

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

describe("TrustedDevicesPage Puppy pairing guidance", () => {
  it("shows guided unlinked Puppy pairing below empty state without starting setup timing", () => {
    const markSpy = vi.spyOn(window.performance, "mark");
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
    expect(
      screen.getByText(
        "When pinned to this Mac, answers run locally and never fall back to cloud models.",
      ),
    ).toBeInTheDocument();
    expect(markSpy).not.toHaveBeenCalledWith("puppy.setup.started");
    markSpy.mockRestore();

    fireEvent.click(screen.getByRole("button", { name: "Check connection" }));
    expect(refresh).toHaveBeenCalledTimes(1);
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
});
