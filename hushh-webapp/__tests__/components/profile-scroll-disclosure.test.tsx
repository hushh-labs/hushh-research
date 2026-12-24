import { createElement } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import TrustedDevicesPage from "@/components/profile/trusted-devices-page";
import { ProfileDisclosureGroup, ProfileInlineDisclosure } from "@/components/profile/profile-disclosure-group";
import { SettingsGroup, SettingsRow } from "@/components/app-ui/settings-ui";
import type { TrustedDevicesModel } from "@/components/profile/use-trusted-devices-model";

function makeTrustedDevicesModel(overrides: Partial<TrustedDevicesModel> = {}): TrustedDevicesModel {
  return {
    devices: [
      {
        device_id: "mac-active",
        device_name: "Kushal's MacBook Pro",
        platform: "macos",
        status: "active",
        created_at: 1_700_000_000_000,
        last_used_at: 1_700_000_100_000,
      },
      {
        device_id: "mac-revoked",
        device_name: "Old MacBook Air",
        platform: "macos",
        status: "revoked",
        created_at: 1_600_000_000_000,
        last_used_at: 1_650_000_000_000,
      },
      {
        device_id: "web-current",
        device_name: "Chrome on macOS",
        platform: "web",
        status: "active",
        created_at: 1_700_000_000_000,
        last_used_at: 1_700_000_200_000,
      },
      {
        device_id: "web-2",
        device_name: "Safari on macOS",
        platform: "web",
        status: "active",
        created_at: 1_700_000_000_000,
        last_used_at: 1_700_000_150_000,
      },
      {
        device_id: "web-3",
        device_name: "Firefox on Linux",
        platform: "web",
        status: "active",
        created_at: 1_700_000_000_000,
        last_used_at: 1_700_000_050_000,
      },
    ],
    busy: false,
    loading: false,
    refreshing: false,
    error: null,
    uncertain: false,
    currentBrowserDeviceId: "web-current",
    pruningWeb: false,
    pruneNotice: null,
    pruneWebConfirmOpen: false,
    confirmation: null,
    verificationUnfinished: false,
    cancellableVerification: false,
    puppyAccess: {},
    puppyReady: false,
    changingPuppy: null,
    puppyNotice: null,
    pendingPuppyWithdrawal: [],
    pendingPodRevocations: [],
    proof: { view: null } as unknown as TrustedDevicesModel["proof"],
    choose: vi.fn(),
    cancel: vi.fn(),
    confirm: vi.fn(),
    refresh: vi.fn(async () => {}),
    openPruneWebConfirm: vi.fn(),
    closePruneWebConfirm: vi.fn(),
    confirmPruneWeb: vi.fn(async () => {}),
    showPuppyAccess: () => false,
    changePuppyAccess: vi.fn(async () => {}),
    testPuppyRelay: vi.fn(async () => {}),
    ...overrides,
  } as unknown as TrustedDevicesModel;
}

describe("Profile excess-scroll disclosures", () => {
  it("collapses ProfileDisclosureGroup and ProfileInlineDisclosure by default and expands on tap", () => {
    render(
      createElement(
        "div",
        null,
        createElement(
          ProfileDisclosureGroup,
          { title: "More preferences", testId: "more-prefs" },
          createElement(SettingsRow, { title: "Send with Enter" }),
        ),
        createElement(
          SettingsGroup,
          { title: "Your settings" },
          createElement(SettingsRow, { title: "Account" }),
          createElement(
            ProfileInlineDisclosure,
            { title: "More settings (2)", testId: "more-settings" },
            createElement(SettingsRow, { title: "Help & feedback" }),
          ),
        ),
      ),
    );

    expect(screen.queryByText("Send with Enter")).toBeNull();
    expect(screen.queryByText("Help & feedback")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "More preferences" }));
    expect(screen.getByText("Send with Enter")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "More settings (2)" }));
    expect(screen.getByText("Help & feedback")).toBeInTheDocument();
  });

  it("collapses revoked linked devices and overflow web sessions on TrustedDevicesPage", () => {
    render(createElement(TrustedDevicesPage, { model: makeTrustedDevicesModel(), panePresentation: true }));

    // Active device + top 2 browsers visible immediately
    expect(screen.getByText("Kushal's MacBook Pro")).toBeInTheDocument();
    expect(screen.getByText("Chrome on macOS")).toBeInTheDocument();
    expect(screen.getByText("Safari on macOS")).toBeInTheDocument();

    // Revoked device and 3rd browser session start collapsed
    expect(screen.queryByText("Old MacBook Air")).toBeNull();
    expect(screen.queryByText("Firefox on Linux")).toBeNull();

    // Expanding disclosures reveals both cleanly
    fireEvent.click(screen.getByRole("button", { name: /Revoked devices \(1\)/i }));
    expect(screen.getByText("Old MacBook Air")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Other browser sessions \(1\)/i }));
    expect(screen.getByText("Firefox on Linux")).toBeInTheDocument();
  });
});
