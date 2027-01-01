import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { StrictMode, useState } from "react";
import { unwindBackLayer } from "@/lib/navigation/back-layers";

import {
  OneLocationOnboardingFlow,
} from "@/components/one-location/onboarding/one-location-onboarding-flow";

const INVITE = {
  circleId: "circle-1",
  circleName: "Meena Family",
  code: "ABCDEFGHJKLM",
};

function createProps(
  overrides: Partial<
    React.ComponentProps<typeof OneLocationOnboardingFlow>
  > = {},
): React.ComponentProps<typeof OneLocationOnboardingFlow> {
  return {
    startAt: "welcome",
    currentUserName: "Test User",
    nativeTest: {
      routeId: "/one/location",
      marker: "native-route-one-location",
      authState: "authenticated",
      dataState: "loaded",
    },
    onBack: vi.fn(),
    onComplete: vi.fn(),
    onSkip: vi.fn(),
    mapPoint: { lat: 19.076, lng: 72.8777 },
    onPrepareOnboardingCircleInvite: vi.fn().mockResolvedValue(INVITE),
    onCopyOnboardingCircleCode: vi.fn(),
    onShareOnboardingCircleCode: vi.fn(),
    onPreviewCircleCode: vi.fn().mockResolvedValue({
      name: "Family",
      ownerDisplayName: "Meena",
      memberCount: 3,
      alreadyMember: false,
    }),
    onAcceptCircleCode: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

function renderFlow(
  overrides: Partial<
    React.ComponentProps<typeof OneLocationOnboardingFlow>
  > = {},
) {
  const props = createProps(overrides);
  const view = render(<OneLocationOnboardingFlow {...props} />);
  return { props, ...view };
}

async function renderReady(
  overrides: Partial<
    React.ComponentProps<typeof OneLocationOnboardingFlow>
  > = {},
) {
  const result = renderFlow({ activeScreen: "ready", ...overrides });
  expect(result.props.onPrepareOnboardingCircleInvite).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Get circle code" }));
  await waitFor(() =>
    expect(
      screen.getByTestId("one-location-onboarding-invite-code"),
    ).toHaveTextContent("ABCD-EFGH-JKLM"),
  );
  return result;
}

describe("OneLocationOnboardingFlow introduction", () => {
  it("hides app chrome while mounted and starts at Features", () => {
    const { unmount } = renderFlow();
    expect(document.documentElement.hasAttribute("data-session-check-active")).toBe(true);
    expect(screen.getByTestId("one-location-onboarding-features")).toBeTruthy();
    expect(screen.queryByLabelText("One Location setup progress")).toBeNull();
    expect(screen.queryByTestId("one-location-onboarding-welcome")).toBeNull();
    expect(screen.queryByText("Your location stays private until you share.")).toBeNull();
    expect(screen.queryByText("Private until you share.")).toBeNull();
    expect(screen.queryByText("Location is ready. Your next tap opens the place picker.")).toBeNull();
    expect(screen.getByRole("button", { name: "Set up later" })).toBeEnabled();
    unmount();
    expect(document.documentElement.hasAttribute("data-session-check-active")).toBe(false);
  });

  it.each(["/one/location", "/one/setup/location"])("unwinds Ready to Features before exiting %s", async (routeId) => {
    const props = createProps({ nativeTest: { ...createProps().nativeTest, routeId } });
    function ControlledFlow() {
      const [activeScreen, setScreen] = useState<"features" | "ready">("ready");
      return <OneLocationOnboardingFlow {...props} activeScreen={activeScreen} onScreenChange={setScreen} />;
    }
    const { unmount } = render(<ControlledFlow />);
    expect(screen.getByTestId("one-location-onboarding-ready")).toBeTruthy();
    expect(screen.queryByLabelText("One Location setup progress")).toBeNull();
    act(() => { expect(unwindBackLayer(routeId)).toBe(true); });
    expect(screen.getByTestId("one-location-onboarding-features")).toBeTruthy();
    expect(props.onBack).not.toHaveBeenCalled();
    act(() => { expect(unwindBackLayer(routeId)).toBe(true); });
    expect(props.onBack).toHaveBeenCalledTimes(1);
    unmount();
    expect(unwindBackLayer(routeId)).toBe(false);
  });

  describe("optional location access without a third screen", () => {
    function ControlledFlow(
      props: React.ComponentProps<typeof OneLocationOnboardingFlow>,
    ) {
      const [activeScreen, setScreen] = useState<
        "features" | "ready"
      >("features");
      return (
        <OneLocationOnboardingFlow
          {...props}
          activeScreen={activeScreen}
          onScreenChange={setScreen}
        />
      );
    }

    it("renders a purposeful split-sheet pre-permission showcase without prompting GPS on mount, keeping manual address entry accessible", async () => {
      const onPrepareLocation = vi.fn().mockResolvedValue(false);
      render(<ControlledFlow {...createProps({ onPrepareLocation })} />);

      expect(onPrepareLocation).not.toHaveBeenCalled();
      const hero = screen.getByTestId("onboarding-place-prepermission-hero");
      expect(within(hero).getByText("Ready to pin your place")).toBeTruthy();
      expect(within(hero).getByText("Allow location access to detect your address automatically.")).toBeTruthy();
      expect(screen.queryByText("Save places like home and work. Then you can share your location and check in with one tap.")).toBeNull();
      expect(screen.queryByText("Used only to find and save this place in your vault.")).toBeNull();
      expect(screen.getByRole("button", { name: "Enter address manually" })).toBeEnabled();
      expect(screen.queryByText("Not set yet")).toBeNull();
      expect(screen.queryByText("Not found yet")).toBeNull();

      fireEvent.click(screen.getByRole("button", { name: "Use my location" }));
      await screen.findByText(/Couldn't find your location/);
      expect(screen.getByRole("button", { name: "Retry location capture" })).toBeEnabled();
    });

    it.each([false, "rejects"] as const)(
      "requests location on a tap and offers a retry after failure (%s)",
      async (outcome) => {
        const onPrepareLocation =
          outcome === "rejects"
            ? vi.fn().mockRejectedValue(new Error("denied"))
            : vi.fn().mockResolvedValue(outcome);
        const props = createProps({ onPrepareLocation });
        render(<ControlledFlow {...props} />);
        fireEvent.click(screen.getByRole("button", { name: "Use my location" }));
        await screen.findByText(/Couldn't find your location/);
        expect(onPrepareLocation).toHaveBeenCalledTimes(1);
        fireEvent.click(screen.getByRole("button", { name: "Retry location capture" }));
        await waitFor(() => expect(onPrepareLocation).toHaveBeenCalledTimes(2));
        await screen.findByText(/Couldn't find your location/);
        expect(screen.queryByTestId("one-location-onboarding-ready")).toBeNull();
        fireEvent.click(screen.getByRole("button", { name: "Set up later" }));
        await waitFor(() => expect(props.onSkip).toHaveBeenCalledTimes(1));
        expect(screen.queryByTestId("one-location-onboarding-ready")).toBeNull();
        expect(screen.queryByTestId("one-location-onboarding-place")).toBeNull();
      },
    );

    it("waits for a real user tap before showing the blocked-browser recovery card on web, without a duplicate Check again button", async () => {
      const deniedError = Object.assign(new Error("User denied Geolocation"), { code: 1 });
      const onPrepareLocation = vi.fn().mockRejectedValue(deniedError);
      render(<ControlledFlow {...createProps({ onPrepareLocation })} />);

      expect(screen.queryByTestId("location-permission-recovery")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Use my location" }));
      await waitFor(() => expect(onPrepareLocation).toHaveBeenNthCalledWith(1, "retry"));
      expect(await screen.findByTestId("location-permission-recovery")).toBeInTheDocument();
      // Onboarding already provides the primary Retry location capture button, so no duplicate Check again CTA.
      expect(screen.queryByRole("button", { name: "Check again" })).toBeNull();

      // Tapping Retry location capture again while still blocked surfaces explicit inline feedback.
      fireEvent.click(screen.getByRole("button", { name: "Retry location capture" }));
      await waitFor(() => expect(onPrepareLocation).toHaveBeenNthCalledWith(2, "retry"));
      expect(await screen.findByTestId("location-permission-recovery-status")).toHaveTextContent(
        /still blocked/i,
      );
    });

    it("retries an explicit capture and saves a manually entered address when the map is offline", async () => {
      const onSave = vi.fn().mockResolvedValue(true);
      const capture = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      const recaptured = { latitude: 20, longitude: 73 };
      const onPick = vi.fn();
      function OfflineSetup() {
        const [point, setPoint] = useState<typeof recaptured | null>(null);
        return <ControlledFlow {...createProps({
          place: { mapInitial: point, address: null, onPickExactLocation: onPick, onSave },
          onPrepareLocation: async (reason) => {
            const ok = await capture(reason);
            if (ok) setPoint(recaptured);
            return ok;
          },
        })} />;
      }
      render(<OfflineSetup />);
      fireEvent.click(screen.getByRole("button", { name: "Use my location" }));
      await screen.findByText(/Couldn't find your location/);
      expect(capture).toHaveBeenNthCalledWith(1, "retry");
      expect(screen.queryByRole("button", { name: "Save & continue" })).toBeNull();
      fireEvent.click(await screen.findByRole("button", { name: "Retry location capture" }));
      await waitFor(() => expect(capture).toHaveBeenNthCalledWith(2, "retry"));
      await screen.findByText(/Map preview unavailable/);
      expect(onPick).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Edit address details" }));
      fireEvent.change(screen.getByRole("textbox", { name: "Address", exact: true }), { target: { value: "15 Lake Road" } });
      fireEvent.click(screen.getByRole("button", { name: "Done" }));
      fireEvent.click(screen.getByRole("button", { name: "Home" }));
      fireEvent.click(screen.getByRole("button", { name: "Save & continue" }));
      await waitFor(() => expect(onSave).toHaveBeenCalledWith("home", "Home", expect.any(Object), "15 Lake Road", { ...recaptured, address: null }));
      expect(screen.getByTestId("one-location-onboarding-ready")).toBeTruthy();
    });

    it("coalesces location acquisition and consumes Back while it settles", async () => {
      const routeId = "/one/location";
      let resolveLocation!: (ready: boolean) => void;
      const onPrepareLocation = vi.fn(() => new Promise<boolean>((resolve) => {
        resolveLocation = resolve;
      }));
      render(
        <ControlledFlow
          {...createProps({ onPrepareLocation })}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Use my location" }));
      expect(await screen.findByRole("button", { name: /Finding location/ })).toBeDisabled();
      expect(onPrepareLocation).toHaveBeenCalledTimes(1);
      expect(screen.getByRole("button", { name: "Set up later" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Go back" })).toBeDisabled();
      act(() => {
        expect(unwindBackLayer(routeId)).toBe(true);
      });
      expect(screen.getByTestId("one-location-onboarding-features")).toBeTruthy();
      await act(async () => resolveLocation(true));
      expect(screen.queryByTestId("one-location-onboarding-ready")).toBeNull();
      expect(screen.getByRole("button", { name: "Set up later" })).toBeEnabled();
      expect(onPrepareLocation).toHaveBeenCalledTimes(1);
    });

    it("waits for the account session and does not request again for a saved place", async () => {
      const onPrepareLocation = vi.fn().mockResolvedValue(true);
      const props = createProps();
      const view = render(<ControlledFlow {...props} />);
      view.rerender(<ControlledFlow {...props} onPrepareLocation={onPrepareLocation} />);
      await act(async () => { await new Promise(resolve => window.setTimeout(resolve, 0)); });
      expect(onPrepareLocation).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Use my location" }));
      await waitFor(() => expect(onPrepareLocation).toHaveBeenCalledTimes(1));
      view.unmount();
      render(<ControlledFlow {...props} onPrepareLocation={onPrepareLocation} savedPlace />);
      await act(async () => { await new Promise(resolve => window.setTimeout(resolve, 0)); });
      expect(onPrepareLocation).toHaveBeenCalledTimes(1);
    });

    it("leaves Strict Mode mounts passive until the owner requests a fix", async () => {
      const onPrepareLocation = vi.fn().mockResolvedValue(true);
      render(<StrictMode><ControlledFlow {...createProps({ onPrepareLocation })} /></StrictMode>);
      await act(async () => { await new Promise(resolve => window.setTimeout(resolve, 0)); });
      expect(onPrepareLocation).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Use my location" }));
      await waitFor(() => expect(onPrepareLocation).toHaveBeenCalledTimes(1));
    });
  });

  it("defers the first screen without preparing an invite or finishing", async () => {
    const { props } = renderFlow();
    fireEvent.click(screen.getByRole("button", { name: "Set up later" }));
    await waitFor(() => expect(props.onSkip).toHaveBeenCalledTimes(1));
    expect(props.onComplete).not.toHaveBeenCalled();
    expect(props.onPrepareOnboardingCircleInvite).not.toHaveBeenCalled();
    expect(screen.queryByTestId("one-location-onboarding-ready")).toBeNull();
    expect(props.onBack).not.toHaveBeenCalled();
  });

  it.each(["welcome", "permissions"] as const)("maps legacy %s entries to Features", (startAt) => {
    renderFlow({ startAt });
    expect(screen.getByTestId("one-location-onboarding-features")).toBeTruthy();
    expect(screen.queryByLabelText("One Location setup progress")).toBeNull();
  });
});

describe("OneLocationOnboardingFlow combined Ready screen", () => {
  it("shows invite, Join, Contacts, and Finish together without auto-opening optional work", async () => {
    const onSyncOnboardingContacts = vi.fn();
    await renderReady({
      contactsStepAvailable: true,
      onSyncOnboardingContacts,
    });

    expect(screen.getByText("Your circle code")).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Join a circle with a code" }),
    ).toHaveAttribute("aria-expanded", "false");
    expect(
      screen.getByRole("button", { name: "Sync contacts" }),
    ).toHaveAttribute("aria-expanded", "false");
    expect(
      screen.getByRole("button", { name: "Open One Location" }),
    ).toBeEnabled();
    expect(onSyncOnboardingContacts).not.toHaveBeenCalled();
  });

  it("uses an evergreen heading while sharing the original circle invite", async () => {
    const invite = { ...INVITE, circleName: "Diwali Special" };
    const { props } = await renderReady({
      onPrepareOnboardingCircleInvite: vi.fn().mockResolvedValue(invite),
    });
    expect(screen.getByText("Your circle code")).toBeTruthy();
    expect(screen.queryByText("Diwali Special")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Share" }));
    expect(props.onShareOnboardingCircleCode).toHaveBeenCalledWith(invite);
  });

  it("keeps only one optional disclosure open", async () => {
    await renderReady({
      contactsStepAvailable: true,
      onSyncOnboardingContacts: vi.fn(),
    });

    fireEvent.click(screen.getByRole("button", { name: "Join a circle with a code" }));
    expect(screen.getByLabelText("Circle code")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    fireEvent.click(screen.getByRole("button", { name: "Sync contacts" }));

    expect(screen.queryByLabelText("Circle code")).toBeNull();
    expect(
      screen.getByRole("button", { name: "Check my contacts" }),
    ).toBeTruthy();
  });

  it("keeps Sync contacts concise with an explicit contact-check action", async () => {
    await renderReady({
      contactsStepAvailable: true,
      onSyncOnboardingContacts: vi.fn(),
    });
    fireEvent.click(screen.getByRole("button", { name: "Sync contacts" }));

    expect(screen.queryByText(/Phone numbers are standardized/)).toBeNull();
    expect(screen.getByRole("button", { name: "Check my contacts" })).toBeEnabled();
  });

  it("syncs contacts only after Check my contacts and sends a selected request", async () => {
    const onSyncOnboardingContacts = vi.fn().mockResolvedValue({
      status: "matched",
      matches: [
        {
          userId: "friend-1",
          displayName: "Aarav Sharma",
          connectionStatus: "request_required",
        },
      ],
    });
    const onAddOnboardingContact = vi.fn().mockResolvedValue(undefined);
    await renderReady({
      contactsStepAvailable: true,
      onSyncOnboardingContacts,
      onAddOnboardingContact,
    });
    fireEvent.click(screen.getByRole("button", { name: "Sync contacts" }));
    expect(onSyncOnboardingContacts).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Check my contacts" }));

    expect(await screen.findByText("Aarav Sharma")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Request" }));
    await waitFor(() =>
      expect(onAddOnboardingContact).toHaveBeenCalledWith("friend-1"),
    );
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(
      screen.getByRole("button", { name: "Open One Location" }),
    ).toBeEnabled();
  });

  it("explains a complete contact check with no eligible matches", async () => {
    await renderReady({
      contactsStepAvailable: true,
      onSyncOnboardingContacts: vi.fn().mockResolvedValue({
        status: "none",
        partial: false,
      }),
    });
    fireEvent.click(screen.getByRole("button", { name: "Sync contacts" }));
    fireEvent.click(screen.getByRole("button", { name: "Check my contacts" }));

    expect(
      await screen.findByText("No eligible contacts matched."),
    ).toBeTruthy();
    expect(
      screen.getByText(/exact verified phone match connect automatically/),
    ).toBeTruthy();
    expect(screen.getByText(/circle code to invite anyone/)).toBeTruthy();
  });

  it("offers the Google account chooser after an empty Google read", async () => {
    // A silent retry re-reads the same (possibly empty) Google account, so
    // an empty read must offer the chooser instead of looping on "none".
    const onSyncOnboardingContacts = vi.fn().mockResolvedValue({
      status: "none",
      partial: false,
    });
    await renderReady({
      contactsStepAvailable: true,
      onSyncOnboardingContacts,
      showGoogleAccountSwitcher: true,
    });
    fireEvent.click(screen.getByRole("button", { name: "Sync contacts" }));
    fireEvent.click(screen.getByRole("button", { name: "Check my contacts" }));

    const switcher = await screen.findByRole("button", {
      name: "Check a different Google account",
    });
    fireEvent.click(switcher);
    await waitFor(() =>
      expect(onSyncOnboardingContacts).toHaveBeenLastCalledWith({
        chooseGoogleAccount: true,
      }),
    );
    // The silent retry stays available beside it.
    expect(
      screen.getByRole("button", { name: "Sync again" }),
    ).toBeTruthy();
  });

  it("hides the account switcher without the flag", async () => {
    await renderReady({
      contactsStepAvailable: true,
      onSyncOnboardingContacts: vi.fn().mockResolvedValue({
        status: "none",
        partial: false,
      }),
    });
    fireEvent.click(screen.getByRole("button", { name: "Sync contacts" }));
    fireEvent.click(screen.getByRole("button", { name: "Check my contacts" }));

    expect(
      await screen.findByText("No eligible contacts matched."),
    ).toBeTruthy();
    expect(
      screen.queryByRole("button", {
        name: "Check a different Google account",
      }),
    ).toBeNull();
  });

  it("requests another account through the sync handler and keeps results on dismiss", async () => {
    const onSyncOnboardingContacts = vi
      .fn()
      .mockResolvedValueOnce({ status: "none", partial: false })
      .mockResolvedValueOnce({ status: "cancelled" });
    await renderReady({
      contactsStepAvailable: true,
      onSyncOnboardingContacts,
      showGoogleAccountSwitcher: true,
    });
    fireEvent.click(screen.getByRole("button", { name: "Sync contacts" }));
    fireEvent.click(screen.getByRole("button", { name: "Check my contacts" }));

    expect(
      await screen.findByText("No eligible contacts matched."),
    ).toBeTruthy();
    expect(onSyncOnboardingContacts).toHaveBeenCalledTimes(1);
    expect(onSyncOnboardingContacts).toHaveBeenNthCalledWith(1, undefined);

    // The switcher run goes through the same internal handler with the flag.
    fireEvent.click(
      screen.getByRole("button", { name: "Check a different Google account" }),
    );
    await waitFor(() =>
      expect(onSyncOnboardingContacts).toHaveBeenNthCalledWith(2, {
        chooseGoogleAccount: true,
      }),
    );
    // Dismissing the chooser is not a reset: the empty state stays instead
    // of dropping back to the primed card.
    expect(
      await screen.findByText("No eligible contacts matched."),
    ).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Check my contacts" }),
    ).toBeNull();
  });

  it("does not present a partial contact check as the whole directory", async () => {
    await renderReady({
      contactsStepAvailable: true,
      onSyncOnboardingContacts: vi.fn().mockResolvedValue({
        status: "none",
        partial: true,
      }),
    });
    fireEvent.click(screen.getByRole("button", { name: "Sync contacts" }));
    fireEvent.click(screen.getByRole("button", { name: "Check my contacts" }));

    expect(
      await screen.findByText("No eligible contacts matched."),
    ).toBeTruthy();
    expect(
      screen.getByText(/Only part of your contact list was checked/),
    ).toBeTruthy();
  });

  it("preserves every connection outcome and partial warning when retrying", async () => {
    const summary =
      "2 contacts need confirmation and are not counted as unmatched or inviteable.";
    const onSyncOnboardingContacts = vi.fn().mockResolvedValue({
      status: "matched",
      partial: true,
      summary,
      matches: [
        {
          userId: "new",
          displayName: "Asha Rao",
          connectionStatus: "auto_connected",
        },
        {
          userId: "existing",
          displayName: "Meena Shah",
          connectionStatus: "already_connected",
        },
        {
          userId: "removed",
          displayName: "Ravi Kumar",
          connectionStatus: "suppressed",
        },
      ],
    });
    const onAddOnboardingContact = vi.fn();
    await renderReady({
      contactsStepAvailable: true,
      onSyncOnboardingContacts,
      onAddOnboardingContact,
    });
    fireEvent.click(screen.getByRole("button", { name: "Sync contacts" }));
    fireEvent.click(screen.getByRole("button", { name: "Check my contacts" }));

    expect(await screen.findByText(summary)).toBeInTheDocument();
    for (const [name, status] of [
      ["Asha Rao", "Connected now"],
      ["Meena Shah", "Already connected"],
      ["Ravi Kumar", "Kept disconnected"],
    ]) {
      expect(
        within(screen.getByText(name).closest("li")!).getByText(status),
      ).toBeInTheDocument();
    }
    expect(screen.queryByRole("button", { name: "Request" })).toBeNull();
    expect(onAddOnboardingContact).not.toHaveBeenCalled();
    onSyncOnboardingContacts.mockResolvedValueOnce({
      status: "none",
      partial: false,
    });
    fireEvent.click(screen.getByRole("button", { name: "Sync again" }));
    expect(
      await screen.findByText("No eligible contacts matched."),
    ).toBeInTheDocument();
    expect(screen.queryByText(summary)).toBeNull();
    expect(onSyncOnboardingContacts).toHaveBeenCalledTimes(2);
  });

  it("retries a device failure that does not require Settings", async () => {
    const onSyncOnboardingContacts = vi
      .fn()
      .mockResolvedValueOnce({
        status: "failed",
        message: "Try the contact check again.",
        canOpenSettings: false,
      })
      .mockResolvedValueOnce({ status: "none", partial: false });
    await renderReady({ contactsSource: "device", onSyncOnboardingContacts });
    fireEvent.click(screen.getByRole("button", { name: "Sync contacts" }));
    fireEvent.click(screen.getByRole("button", { name: "Check my contacts" }));
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(
      await screen.findByText("No eligible contacts matched."),
    ).toBeInTheDocument();
    expect(onSyncOnboardingContacts).toHaveBeenCalledTimes(2);
  });

  it("updates the inline results when Settings resumes the contact check", async () => {
    const onOpenContactSettings = vi.fn();
    const onSyncOnboardingContacts = vi
      .fn()
      .mockResolvedValueOnce({
        status: "failed",
        message: "Contacts access is off.",
        canOpenSettings: true,
      })
      .mockResolvedValueOnce({
        status: "matched",
        matches: [
          {
            userId: "new",
            displayName: "Asha Rao",
            connectionStatus: "auto_connected",
          },
        ],
      });
    await renderReady({ onSyncOnboardingContacts, onOpenContactSettings });
    fireEvent.click(screen.getByRole("button", { name: "Sync contacts" }));
    fireEvent.click(screen.getByRole("button", { name: "Check my contacts" }));
    fireEvent.click(await screen.findByRole("button", { name: "Open Settings" }));

    await act(async () => onOpenContactSettings.mock.calls[0][0]());
    expect(await screen.findByText("Asha Rao")).toBeInTheDocument();
    expect(screen.getByText("Connected now")).toBeInTheDocument();
    expect(screen.queryByText("Contacts access is off.")).toBeNull();
    expect(onSyncOnboardingContacts).toHaveBeenCalledTimes(2);
  });

  it("shows contact denial recovery without blocking Finish", async () => {
    const onOpenContactSettings = vi.fn();
    await renderReady({
      contactsStepAvailable: true,
      onSyncOnboardingContacts: vi.fn().mockResolvedValue({
        status: "failed",
        message: "Contacts access is off.",
        canOpenSettings: true,
      }),
      onOpenContactSettings,
    });
    fireEvent.click(screen.getByRole("button", { name: "Sync contacts" }));
    fireEvent.click(screen.getByRole("button", { name: "Check my contacts" }));

    expect(await screen.findByText("Contacts access is off.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open Settings" }));
    expect(onOpenContactSettings).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(
      screen.getByRole("button", { name: "Open One Location" }),
    ).toBeEnabled();
  });

  it("previews and accepts a Circle code", async () => {
    const onAcceptCircleCode = vi.fn().mockResolvedValue(undefined);
    await renderReady({ onAcceptCircleCode });
    fireEvent.click(screen.getByRole("button", { name: "Join a circle with a code" }));
    fireEvent.change(screen.getByLabelText("Circle code"), {
      target: { value: "ZXCVBNMASDFG" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Preview circle" }));

    expect(await screen.findByText("Family")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Join circle", exact: true }));
    await waitFor(() =>
      expect(onAcceptCircleCode).toHaveBeenCalledWith("ZXCVBNMASDFG"),
    );
    expect(
      await screen.findByText(/You'll join Family after setup/),
    ).toBeTruthy();
  });

  it("rejects the owner's own invite code without a lookup", async () => {
    const onPreviewCircleCode = vi.fn();
    await renderReady({ onPreviewCircleCode });
    fireEvent.click(screen.getByRole("button", { name: "Join a circle with a code" }));
    fireEvent.change(screen.getByLabelText("Circle code"), {
      target: { value: "ABCD-EFGH-JKLM" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Preview circle" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("your own code");
    expect(onPreviewCircleCode).not.toHaveBeenCalled();
  });

  it("copies and shares the invite code", async () => {
    const { props } = await renderReady();
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    fireEvent.click(screen.getByRole("button", { name: "Share" }));

    expect(props.onCopyOnboardingCircleCode).toHaveBeenCalledWith(INVITE.code);
    expect(props.onShareOnboardingCircleCode).toHaveBeenCalledWith(INVITE);
  });

  it("keeps Finish available when invite provisioning fails", async () => {
    renderFlow({
      activeScreen: "ready",
      onPrepareOnboardingCircleInvite: vi
        .fn()
        .mockRejectedValue(new Error("offline")),
    });

    fireEvent.click(screen.getByRole("button", { name: "Get circle code" }));
    expect(
      await screen.findByRole("button", { name: "Try again" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Open One Location" }),
    ).toBeEnabled();
  });

  it("completes only after the terminal CTA is pressed", async () => {
    const { props } = await renderReady();
    expect(props.onComplete).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Open One Location" }));
    expect(props.onComplete).toHaveBeenCalledTimes(1);
  });

  it("returns from Ready to Features", async () => {
    const onScreenChange = vi.fn();
    await renderReady({ onScreenChange });
    fireEvent.click(screen.getByRole("button", { name: "Go back" }));
    expect(onScreenChange).toHaveBeenLastCalledWith("features");
  });

  it("keeps the map claim honest", async () => {
    await renderReady({ mapPoint: null });
    expect(
      screen.getByRole("heading", { name: "Build your circle" }),
    ).toBeTruthy();
    expect(screen.getByText("Turn on Location when you're ready.")).toBeTruthy();
  });
});
