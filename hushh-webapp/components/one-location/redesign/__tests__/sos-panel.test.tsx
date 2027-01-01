// @vitest-environment jsdom
import {
  act,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import fs from "node:fs";
import path from "node:path";

import { SosPanel } from "@/components/one-location/redesign/sos-panel";
import { isSosShareReadyRecipient } from "@/lib/one-location/sos-trigger";
import { baseProps, recipient } from "./sos-panel-fixtures";
import { toast } from "sonner";
import { appInteractionCoordinator } from "@/lib/interaction/interaction-intent-coordinator";

const nativeSections = vi.hoisted(() => vi.fn());
vi.mock("../native-location-workspace", async (importOriginal) => {
  const original = await importOriginal<typeof import("../native-location-workspace")>();
  return {
    ...original,
    NativeLocationLayer: (props: Parameters<typeof original.NativeLocationLayer>[0]) => {
      nativeSections(props.sections);
      return props.children;
    },
  };
});

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn(), message: vi.fn() },
}));
const toastError = vi.mocked(toast.error);

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  appInteractionCoordinator.handleLifecycle("active");
  vi.runOnlyPendingTimers();
  vi.useRealTimers();
  vi.clearAllMocks();
});

const getHoldButton = () =>
  screen.getByRole("button", { name: /press and hold for two seconds/i });

describe("SosPanel", () => {
  it("keeps a large Circle compact across the ready, sent and stop summaries", () => {
    const contacts = Array.from({ length: 20 }, (_, index) => recipient({
      userId: `contact-${index}`, displayName: `Contact ${index + 1}`,
    }));
    const { rerender } = render(<SosPanel {...baseProps} recipients={contacts} deviceLocationPaused />);
    expect(screen.getByTestId("sos-recipient-summary")).toHaveTextContent(
      "Your Save My Soul circle will receive an alert",
    );
    expect(getHoldButton()).toHaveAccessibleName(/to Contact 1, Contact 2, Contact 3, and 17 more$/);
    expect(screen.getByRole("button", { name: "18 more" }).closest("p")).toHaveTextContent(
      /^Alert Contact 1, Contact 2, and 18 more \(location updates are paused/,
    );
    expect(nativeSections).toHaveBeenLastCalledWith(expect.arrayContaining([
      expect.objectContaining({ key: "contacts", rows: expect.arrayContaining([
        expect.objectContaining({ key: "contacts", label: "Contact 1, Contact 2, Contact 3, and 17 more" }),
      ]) }),
    ]));
    // The sent roster remains authoritative if the current Circle changes.
    rerender(<SosPanel {...baseProps} active dispatchStatus="sent"
      sentRecipientNames={contacts.map(contact => contact.displayName)} />);
    expect(screen.getByTestId("sos-status-label")).toHaveTextContent("Save My Soul alert sent to Contact 1, Contact 2, Contact 3, and 17 more.");
    fireEvent.click(screen.getByRole("button", { name: "Stop Save My Soul alert" }));
    expect(screen.getByRole("alertdialog")).toHaveAccessibleName(
      "Stop Save My Soul alert and stop sharing location?",
    );
    expect(baseProps.onStopSos).not.toHaveBeenCalled();
  });

  it("lists up to 3 emergency recipients verbatim without collapsing to 'and N more'", () => {
    const threeContacts = ["Alice", "Bob", "Carol"].map((name, index) =>
      recipient({ userId: `r-${index}`, displayName: name }),
    );
    render(<SosPanel {...baseProps} recipients={threeContacts} />);
    expect(screen.getByTestId("sos-recipient-summary")).toHaveTextContent(
      "Your Save My Soul circle will receive an alert",
    );
    expect(getHoldButton()).toHaveAccessibleName(/to Alice, Bob, and Carol$/);
  });

  it.each([
    ["sending", "Sending alert"],
    ["unconfirmed", "Delivery not confirmed"],
    ["failed", "Alert could not be sent"],
    ["sent", "Save My Soul alert sent to Carol."],
    ["email-only", "Email alert sent to Carol."],
  ] as const)("keeps a nonempty message neutral while delivery is %s on web and native", async (dispatchStatus, status) => {
    const onTrigger = vi.fn();
    const { rerender } = render(<SosPanel {...baseProps} onTrigger={onTrigger} />);
    fireEvent.click(screen.getByRole("button", { name: "Need help now" }));
    fireEvent.pointerDown(getHoldButton(), { button: 0, pointerId: 1 });
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    expect(onTrigger).toHaveBeenCalledExactlyOnceWith("Need help now");
    rerender(<SosPanel {...baseProps} onTrigger={onTrigger} active dispatchStatus={dispatchStatus} />);
    expect(screen.getByTestId("sos-status-label")).toHaveTextContent(status);
    expect(screen.getByText('Message: “Need help now”')).toBeVisible();
    expect(screen.queryByText(/Sent message/i)).toBeNull();
    expect(nativeSections).toHaveBeenLastCalledWith(expect.arrayContaining([
      expect.objectContaining({ key: "active", rows: expect.arrayContaining([
        expect.objectContaining({ key: "sent", label: "Message", detail: "Need help now" }),
      ]) }),
    ]));
  });

  it.each(["wall", "monotonic"] as const)(
    "rejects an overdue hold when the %s clock advances before lifecycle callbacks arrive",
    async (clock) => {
      const onTrigger = vi.fn();
      render(<SosPanel {...baseProps} onTrigger={onTrigger} />);
      fireEvent.click(screen.getByRole("button", { name: "Need help now" }));
      const hold = getHoldButton();
      fireEvent.pointerDown(hold, { button: 0, pointerId: 1 });
      await act(async () => vi.advanceTimersByTimeAsync(500));
      // Either clock must independently veto an old intent after suspension.
      const monotonicClock =
        clock === "monotonic"
          ? vi
              .spyOn(performance, "now")
              .mockReturnValue(performance.now() + 86_400_000)
          : null;
      if (clock === "wall") vi.setSystemTime(Date.now() + 86_400_000);
      await act(async () => vi.advanceTimersByTimeAsync(2_000));
      expect(onTrigger).not.toHaveBeenCalled();
      monotonicClock?.mockRestore();
      fireEvent.pointerDown(hold, { button: 0, pointerId: 2 });
      await act(async () => vi.advanceTimersByTimeAsync(2_000));
      expect(onTrigger).toHaveBeenCalledExactlyOnceWith("Need help now");
    },
  );

  it("cancels a pending hold on native background without DOM visibility events", async () => {
    const onTrigger = vi.fn();
    render(<SosPanel {...baseProps} onTrigger={onTrigger} />);
    fireEvent.click(screen.getByRole("button", { name: "Need help now" }));
    const hold = getHoldButton();
    fireEvent.pointerDown(hold, { button: 0, pointerId: 1 });
    await act(async () => vi.advanceTimersByTimeAsync(500));
    act(() => appInteractionCoordinator.handleLifecycle("background"));
    await act(async () => vi.advanceTimersByTimeAsync(2_500));
    act(() => appInteractionCoordinator.handleLifecycle("active"));
    await act(async () => vi.advanceTimersByTimeAsync(2_500));
    expect(onTrigger).not.toHaveBeenCalled();
    fireEvent.pointerUp(hold, { pointerId: 1 });
    // Returning to the app requires a new deliberate gesture.
    fireEvent.pointerDown(hold, { button: 0, pointerId: 2 });
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    expect(onTrigger).toHaveBeenCalledExactlyOnceWith("Need help now");
  });

  it("cancels a hold on lost pointer capture", async () => {
    const onTrigger = vi.fn();
    render(<SosPanel {...baseProps} onTrigger={onTrigger} />);
    fireEvent.click(screen.getByRole("button", { name: "Need help now" }));
    const hold = getHoldButton();
    fireEvent.pointerDown(hold, { button: 0, pointerId: 1 });
    await act(async () => vi.advanceTimersByTimeAsync(500));
    fireEvent.lostPointerCapture(hold, { pointerId: 1 });
    await act(async () => vi.advanceTimersByTimeAsync(2_500));
    expect(onTrigger).not.toHaveBeenCalled();
  });

  it("keeps the composer usable and names recipients explicitly without per-person diagnostics", () => {
    render(
      <SosPanel
        {...baseProps}
        contactCount={3}
        isRecipientShareReady={isSosShareReadyRecipient}
        recipients={[
          recipient({
            userId: "ready",
            displayName: "Ankit Kumar Singh",
            keyId: "key",
            publicKeyJwk: { kty: "EC" },
          }),
          recipient({
            userId: "key-missing",
            displayName: "Meena Shah",
            canReceiveLocation: false,
          }),
        ]}
      />,
    );
    expect(screen.getByTestId("sos-recipient-summary")).toHaveTextContent(
      "Your Save My Soul circle will receive an alert",
    );
    expect(screen.getByTestId("sos-recipient-summary").textContent).not.toMatch(
      /text message/i,
    );
    expect(
      screen.queryByText("Send your location to emergency contacts."),
    ).toBeNull();
    expect(
      screen.queryByText("Your live location is included."),
    ).toBeNull();
    expect(
      screen.getByText("Alert Ankit Kumar Singh, Meena Shah, and 1 more with your live location."),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Edit emergency contacts" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(
        /needs? attention|contacts ready|account verification|unlock once/i,
      ),
    ).toBeNull();
    // Single red hold send control: no competing "Send · 2s" button on composer.
    expect(screen.queryByTestId("sos-send-custom-message")).toBeNull();
    expect(screen.queryByText(/Send · 2s/)).toBeNull();
    expect(getHoldButton()).toBeEnabled();
  });

  it("allows send-time authoritative revalidation when every cached receiving key is pending", async () => {
    const onTrigger = vi.fn();
    render(
      <SosPanel
        {...baseProps}
        recipients={[
          recipient({
            userId: "first",
            displayName: "First contact",
            canReceiveLocation: false,
          }),
          recipient({
            userId: "second",
            displayName: "Second contact",
            canReceiveLocation: false,
            phoneVerified: false,
          }),
        ]}
        isRecipientShareReady={isSosShareReadyRecipient}
        onTrigger={onTrigger}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Need help now" }));
    const hold = getHoldButton();
    expect(hold).toBeEnabled();
    fireEvent.pointerDown(hold, { button: 0, pointerId: 1 });
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    expect(onTrigger).toHaveBeenCalledExactlyOnceWith("Need help now");
    expect(screen.queryByText("Alert active")).toBeNull();
  });

  it("keeps Stop available if the circle becomes empty during an active alert", () => {
    render(<SosPanel {...baseProps} active recipients={[]} />);
    expect(screen.getByRole("button", { name: "Stop Save My Soul alert" })).toBeEnabled();
  });

  it("keeps a known selected Circle sendable while the recipient projection is loading", () => {
    render(
      <SosPanel {...baseProps} recipients={[]} contactCount={2} recipientsLoading />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Need help now" }));
    expect(getHoldButton()).toBeEnabled();
    expect(
      screen.queryByRole("button", { name: "Add emergency contacts" }),
    ).toBeNull();
  });

  it("cancels a keyboard hold when focus leaves the button", () => {
    const onTrigger = vi.fn();
    render(<SosPanel {...baseProps} onTrigger={onTrigger} />);
    fireEvent.click(screen.getByRole("button", { name: "Need help now" }));
    const hold = getHoldButton();
    fireEvent.keyDown(hold, { key: " " });
    act(() => vi.advanceTimersByTime(500));
    fireEvent.blur(hold);
    act(() => vi.advanceTimersByTime(2_000));
    expect(onTrigger).not.toHaveBeenCalled();
  });

  it.each(["pointer", "keyboard"] as const)(
    "sends a preset through a two-second %s hold exactly once even after late release",
    async (mode) => {
      const onTrigger = vi.fn().mockResolvedValue(undefined);
      const onPrepareSend = vi.fn<(signal: AbortSignal) => void>();
      render(
        <SosPanel
          {...baseProps}
          contactCount={8}
          onTrigger={onTrigger}
          onPrepareSend={onPrepareSend}
        />,
      );
      expect(screen.getByText("Choose or type a message")).toBeInTheDocument();
      expect(screen.queryByText("Pick a quick message.")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Need help now" }));
      const hold = getHoldButton();
      if (mode === "pointer") {
        fireEvent.pointerDown(hold, { button: 0, pointerId: 1 });
      } else {
        fireEvent.keyDown(hold, { key: " " });
      }
      expect(onPrepareSend).toHaveBeenCalledTimes(1);
      expect(onPrepareSend.mock.calls[0]?.[0].aborted).toBe(false);
      act(() => vi.advanceTimersByTime(1_999));
      expect(onTrigger).not.toHaveBeenCalled();
      await act(async () => vi.advanceTimersByTime(1));
      expect(onTrigger).toHaveBeenCalledWith("Need help now");
      await act(async () => vi.advanceTimersByTime(2_000));
      if (mode === "pointer") {
        fireEvent.pointerUp(hold, { pointerId: 1 });
        fireEvent.click(hold);
      } else {
        fireEvent.keyUp(hold, { key: " " });
      }
      await act(async () => vi.advanceTimersByTime(2_000));
      expect(onTrigger).toHaveBeenCalledTimes(1);
    },
  );

  it("cancels preparation and sending when a pointer hold is interrupted", () => {
    const onTrigger = vi.fn();
    const onPrepareSend = vi.fn<(signal: AbortSignal) => void>();
    render(
      <SosPanel
        {...baseProps}
        onTrigger={onTrigger}
        onPrepareSend={onPrepareSend}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Need help now" }));
    const hold = getHoldButton();
    fireEvent.pointerDown(hold, { button: 0, pointerId: 1 });
    act(() => vi.advanceTimersByTime(1_500));
    fireEvent.pointerUp(hold, { pointerId: 1 });
    act(() => vi.advanceTimersByTime(3_000));
    expect(onPrepareSend).toHaveBeenCalledTimes(1);
    expect(onPrepareSend.mock.calls[0]?.[0].aborted).toBe(true);
    expect(onTrigger).not.toHaveBeenCalled();
  });

  it("renders the SMS workflow with minimal header, Edit action, named recipient below hold button, and no redundant lines", () => {
    render(<SosPanel {...baseProps} />);

    expect(
      screen.getByRole("heading", { level: 1, name: "Save My Soul alert" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Edit emergency contacts" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("Send your location to emergency contacts."),
    ).toBeNull();
    expect(screen.getByTestId("sos-recipient-summary")).toHaveTextContent(
      "Your Save My Soul circle will receive an alert",
    );
    expect(
      screen.queryByText("Your live location is included."),
    ).toBeNull();
    expect(
      screen.getByText("Alert Carol with your live location."),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("sos-send-custom-message")).toBeNull();
    expect(screen.queryByText(/Call 112/i)).toBeNull();
    expect(screen.queryByTestId("sos-emergency-actions")).toBeNull();
    expect(screen.queryByText(/voice note/i)).toBeNull();
  });

  it("warns before hold when location is blocked and supports sending without location", async () => {
    const onSendWithoutLocation = vi.fn().mockResolvedValue(undefined);
    render(
      <SosPanel
        {...baseProps}
        locationBlocked
        onSendWithoutLocation={onSendWithoutLocation}
      />,
    );

    expect(
      screen.queryByText("Your live location is included."),
    ).not.toBeInTheDocument();
    expect(
      screen.getByTestId("sos-location-blocked-warning"),
    ).toHaveTextContent(
      "Location is off. Turn it on to include your location, or send without it.",
    );

    fireEvent.change(screen.getByRole("textbox", { name: "Or write your own" }), {
      target: { value: "Call me right away" },
    });
    const fallback = screen.getByTestId("sos-send-without-location");
    expect(fallback).toHaveTextContent("Send without location");

    await act(async () => {
      fireEvent.click(fallback);
    });
    expect(onSendWithoutLocation).toHaveBeenCalledExactlyOnceWith(
      "Call me right away",
    );
  });

  it("preserves controlled customMessage across parent navigation and remounts", () => {
    const onCustomMessageChange = vi.fn();
    const { rerender } = render(
      <SosPanel
        {...baseProps}
        customMessage="I'm not safe"
        onCustomMessageChange={onCustomMessageChange}
      />,
    );

    const composer = screen.getByRole("textbox", { name: "Or write your own" });
    expect(composer).toHaveValue("I'm not safe");
    expect(
      screen.getByRole("button", { name: "I'm not safe" }),
    ).toHaveAttribute("aria-pressed", "true");

    fireEvent.change(composer, { target: { value: "At Terminal 2" } });
    expect(onCustomMessageChange).toHaveBeenCalledWith("At Terminal 2");

    rerender(
      <SosPanel
        {...baseProps}
        customMessage="At Terminal 2"
        onCustomMessageChange={onCustomMessageChange}
      />,
    );
    expect(composer).toHaveValue("At Terminal 2");
  });

  it("names recipients explicitly on the active confirmation card", () => {
    const { rerender } = render(
      <SosPanel
        {...baseProps}
        active
        dispatchStatus="sent"
        sentRecipientNames={["Ankit Kumar Singh"]}
      />,
    );
    expect(screen.getByTestId("sos-status-label")).toHaveTextContent(
      "Save My Soul alert sent to Ankit Kumar Singh.",
    );

    // Falls back to current recipients when sentRecipientNames is omitted.
    rerender(<SosPanel {...baseProps} active dispatchStatus="sent" />);
    expect(screen.getByTestId("sos-status-label")).toHaveTextContent(
      "Save My Soul alert sent to Carol.",
    );

    // Falls back to generic "Save My Soul alert sent" only when no recipient names exist.
    rerender(
      <SosPanel {...baseProps} active dispatchStatus="sent" recipients={[]} />,
    );
    expect(screen.getByTestId("sos-status-label")).toHaveTextContent(
      /^Save My Soul alert sent$/,
    );
  });

  it("does not send when the hold is released before two seconds", () => {
    const onTrigger = vi.fn();
    render(<SosPanel {...baseProps} onTrigger={onTrigger} />);
    const hold = getHoldButton();

    fireEvent.pointerDown(hold, { button: 0, pointerId: 1 });
    act(() => vi.advanceTimersByTime(1_500));
    fireEvent.pointerUp(hold, { pointerId: 1 });
    act(() => vi.advanceTimersByTime(1_000));

    expect(onTrigger).not.toHaveBeenCalled();
  });

  it("sends exactly once after a continuous two-second hold", () => {
    const onTrigger = vi.fn();
    render(<SosPanel {...baseProps} onTrigger={onTrigger} />);
    const hold = getHoldButton();

    fireEvent.pointerDown(hold, { button: 0, pointerId: 1 });
    act(() => vi.advanceTimersByTime(2_000));
    fireEvent.pointerUp(hold, { pointerId: 1 });
    act(() => vi.advanceTimersByTime(2_000));

    expect(onTrigger).toHaveBeenCalledTimes(1);
    expect(onTrigger).toHaveBeenCalledWith(null);
  });

  it("stays pressable when the trigger bails out without ever going busy", async () => {
    const onTrigger = vi.fn().mockResolvedValue(undefined);
    render(<SosPanel {...baseProps} onTrigger={onTrigger} />);
    const hold = getHoldButton();

    fireEvent.pointerDown(hold, { button: 0, pointerId: 1 });
    act(() => vi.advanceTimersByTime(2_000));
    fireEvent.pointerUp(hold, { pointerId: 1 });
    expect(onTrigger).toHaveBeenCalledTimes(1);

    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.getByTestId("sos-status-label")).toHaveTextContent(
      "Hold 2 seconds",
    );

    fireEvent.pointerDown(hold, { button: 0, pointerId: 2 });
    act(() => vi.advanceTimersByTime(2_000));
    fireEvent.pointerUp(hold, { pointerId: 2 });

    expect(onTrigger).toHaveBeenCalledTimes(2);
  });

  it.each(["Enter", " "])(
    "suppresses repeated %s activation after a completed hold returns without an active alert",
    async (key) => {
      const onTrigger = vi.fn().mockResolvedValue(undefined);
      render(<SosPanel {...baseProps} onTrigger={onTrigger} />);
      fireEvent.click(screen.getByRole("button", { name: "I'm not safe" }));
      const hold = getHoldButton();
      fireEvent.keyDown(hold, { key });
      await act(async () => {
        vi.advanceTimersByTime(2_000);
      });
      expect(onTrigger).toHaveBeenCalledTimes(1);
      expect(fireEvent.keyDown(hold, { key, repeat: true })).toBe(false);
      act(() => vi.advanceTimersByTime(2_000));
      fireEvent.keyUp(hold, { key });
      expect(onTrigger).toHaveBeenCalledTimes(1);
    },
  );

  it("keeps typed messages staged until the hold completes", () => {
    const onTrigger = vi.fn();
    render(<SosPanel {...baseProps} onTrigger={onTrigger} />);

    fireEvent.change(screen.getByLabelText("Or write your own"), {
      target: { value: "Emergency" },
    });

    expect(onTrigger).not.toHaveBeenCalled();

    const hold = getHoldButton();
    fireEvent.pointerDown(hold, { button: 0, pointerId: 1 });
    act(() => vi.advanceTimersByTime(2_000));
    fireEvent.pointerUp(hold, { pointerId: 1 });

    expect(onTrigger).toHaveBeenCalledTimes(1);
    expect(onTrigger).toHaveBeenCalledWith("Emergency");
  });

  it("passes the selected fixed message and exposes emergency contacts edit", () => {
    const onTrigger = vi.fn();
    const onEditContacts = vi.fn();
    render(
      <SosPanel
        {...baseProps}
        onTrigger={onTrigger}
        onEditContacts={onEditContacts}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "I'm not safe" }));
    const hold = getHoldButton();
    fireEvent.pointerDown(hold, { button: 0, pointerId: 1 });
    act(() => vi.advanceTimersByTime(2_000));
    expect(onTrigger).toHaveBeenCalledWith("I'm not safe");

    fireEvent.click(
      screen.getByRole("button", { name: "Edit emergency contacts" }),
    );
    expect(onEditContacts).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
  });

  it("populates one editable message from presets", () => {
    const onTrigger = vi.fn();
    render(<SosPanel {...baseProps} onTrigger={onTrigger} />);
    const composer = screen.getByRole("textbox", { name: "Or write your own" });

    fireEvent.click(screen.getByRole("button", { name: "I'm not safe" }));
    expect(
      screen.getByRole("button", { name: "I'm not safe" }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(composer).toHaveValue("I'm not safe");

    fireEvent.change(composer, { target: { value: "Please call me" } });
    expect(
      screen.getByRole("button", { name: "I'm not safe" }),
    ).toHaveAttribute("aria-pressed", "false");
    expect(onTrigger).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Need help now" }));
    expect(composer).toHaveValue("Need help now");
    expect(screen.getByRole("button", { name: "Need help now" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("counts the message to 140 characters and fails closed above the limit", () => {
    render(<SosPanel {...baseProps} />);

    const composer = screen.getByRole("textbox", { name: "Or write your own" });
    const hold = getHoldButton();

    expect(screen.getByText("0/140")).toBeInTheDocument();
    expect(hold).toBeEnabled();

    fireEvent.change(composer, { target: { value: "a".repeat(140) } });
    expect(screen.getByText("140/140")).toBeInTheDocument();
    expect(hold).toBeEnabled();
    expect(screen.queryByText("Message is too long")).toBeNull();

    fireEvent.change(composer, { target: { value: "a".repeat(141) } });
    expect(screen.getByText("141/140")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Message is too long");
    expect(hold).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Need help now" }));
    expect(composer).toHaveValue("Need help now");
    expect(hold).toBeEnabled();
  });

  it("shows hold progress on the circle and clears it on release", () => {
    render(<SosPanel {...baseProps} />);
    const hold = getHoldButton();

    fireEvent.pointerDown(hold, { button: 0, pointerId: 1 });
    act(() => vi.advanceTimersByTime(1_000));
    const ring = screen.getByTestId("sos-sms-progress");
    const circumference = Number(ring.getAttribute("stroke-dasharray"));
    const dashOffset = Number(ring.getAttribute("stroke-dashoffset"));
    expect(circumference).toBeCloseTo(2 * Math.PI * 168, 1);
    expect(dashOffset / circumference).toBeGreaterThan(0.4);
    expect(dashOffset / circumference).toBeLessThan(0.6);
    expect(baseProps.onTrigger).not.toHaveBeenCalled();

    fireEvent.pointerUp(hold, { pointerId: 1 });
    expect(screen.queryByTestId("sos-sms-progress")).toBeNull();
    act(() => vi.advanceTimersByTime(2_000));
    expect(baseProps.onTrigger).not.toHaveBeenCalled();
  });

  it("cancels an in-flight hold when the message changes", () => {
    const onTrigger = vi.fn();
    render(<SosPanel {...baseProps} onTrigger={onTrigger} />);
    const composer = screen.getByRole("textbox", { name: "Or write your own" });
    fireEvent.change(composer, { target: { value: "First message" } });
    const hold = getHoldButton();
    fireEvent.pointerDown(hold, { button: 0, pointerId: 1 });
    act(() => vi.advanceTimersByTime(1_000));
    fireEvent.change(composer, { target: { value: "Changed message" } });
    act(() => vi.advanceTimersByTime(2_000));
    expect(onTrigger).not.toHaveBeenCalled();
  });

  it("fails closed and prompts to add a contact when none are ready", () => {
    const onTrigger = vi.fn();
    render(<SosPanel {...baseProps} recipients={[]} onTrigger={onTrigger} emergency={{countryCode: "IN", countryName: "India", number: "112"}} emergencyStatus="resolved" />);
    expect(
      screen.queryByRole("button", {
        name: /press and hold for two seconds/i,
      }),
    ).toBeNull();
    expect(screen.queryByText("No emergency contacts")).toBeNull();
    expect(screen.getByTestId("sms-empty-setup-guide")).toBeInTheDocument();
    expect(screen.queryByText("How SMS works")).toBeNull();
    expect(
      screen.queryByText(
        /Safe preview. No alert will be sent/i,
      ),
    ).toBeNull();
    expect(
      screen.queryByText(/You can stop the alert anytime with one tap once you are safe\./i),
    ).toBeNull();
    const emptyGuide = screen.getByTestId("sms-empty-setup-guide");
    expect(emptyGuide).toHaveClass("items-center", "justify-center", "text-center");
    const smsIcon = emptyGuide.querySelector("[data-one-sms-text-icon]");
    expect(smsIcon).not.toBeNull();
    expect(smsIcon?.textContent).toBe("SMS");
    expect(smsIcon?.className).toContain("rounded-full");
    expect(smsIcon?.className).toContain("bg-[color:var(--app-destructive)]");
    const addContactsButton = screen.getByRole("button", { name: "Add emergency contacts" });
    expect(addContactsButton).toBeInTheDocument();
    expect(addContactsButton).toHaveClass("h-9", "min-h-9", "w-auto");
    expect(screen.getByRole("link", { name: "Dial 112" })).toHaveAttribute("href", "tel:112");
    expect(nativeSections.mock.lastCall?.[0]).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ key: "activation" }),
    ]));
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    act(() => vi.advanceTimersByTime(3_000));
    expect(onTrigger).not.toHaveBeenCalled();
    expect(toastError).not.toHaveBeenCalled();
  });

  it("uses the resolved local number instead of the fallback", () => {
    render(
      <SosPanel
        {...baseProps}
        emergency={{
          countryCode: "US",
          countryName: "United States",
          number: "911",
        }}
      />,
    );
    const ref = screen.getByTestId("sms-local-emergency-reference");
    expect(ref).toHaveTextContent("911");
    expect(ref).toHaveTextContent("United States");
    expect(screen.getByRole("link", { name: "Dial 911" })).toHaveAttribute("href", "tel:911");
  });

  it("cancels a hold before dispatch and aborts preparation", () => {
    const prepare = vi.fn();
    render(<SosPanel {...baseProps} onPrepareSend={prepare} />);
    fireEvent.pointerDown(getHoldButton(), { button: 0, pointerId: 1 });
    act(() => vi.advanceTimersByTime(500));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(prepare.mock.calls[0]?.[0].aborted).toBe(true);
    act(() => vi.advanceTimersByTime(3_000));
    expect(baseProps.onTrigger).not.toHaveBeenCalled();
    expect(baseProps.onClose).toHaveBeenCalledTimes(1);
  });

  it("offers an exit when preparation stalls before the owner reports busy", async () => {
    const onTrigger = vi.fn(() => new Promise<void>(() => {}));
    render(<SosPanel {...baseProps} onTrigger={onTrigger} />);
    fireEvent.pointerDown(getHoldButton(), { button: 0, pointerId: 1 });
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    expect(getHoldButton()).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(baseProps.onClose).toHaveBeenCalledTimes(1);
    expect(onTrigger).toHaveBeenCalledTimes(1);
  });

  it("lets the owner leave a pending dispatch without repeating or stopping it", () => {
    render(<SosPanel {...baseProps} busy dispatchStatus="sending" emergency={null} />);
    expect(screen.queryByRole("link")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(baseProps.onClose).toHaveBeenCalledTimes(1);
    expect(baseProps.onTrigger).not.toHaveBeenCalled();
    expect(baseProps.onStopSos).not.toHaveBeenCalled();
  });

  it("does not flash the empty state while the SMS Circle roster is refreshing", () => {
    const { rerender } = render(
      <SosPanel {...baseProps} recipients={[]} recipientsLoading />,
    );

    expect(screen.getByRole("status")).toHaveTextContent(
      "Updating your Save My Soul Circle",
    );
    expect(screen.queryByText("No emergency contacts")).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Add emergency contacts" }),
    ).toBeNull();

    rerender(
      <SosPanel {...baseProps} recipients={[]} recipientsLoading={false} />,
    );
    expect(screen.queryByText("No emergency contacts")).toBeNull();
    expect(
      screen.getByRole("button", { name: "Add emergency contacts" }),
    ).toBeInTheDocument();
  });

  it("reflects paused device updates in the hold caption when deviceLocationPaused is true", () => {
    render(<SosPanel {...baseProps} deviceLocationPaused />);
    expect(
      screen.getByText(/location updates are paused; will try to include your location or send without updates/i),
    ).toBeInTheDocument();
  });

  it("does not prompt to add a contact when at least one is ready", () => {
    render(<SosPanel {...baseProps} />);
    const hold = getHoldButton();
    fireEvent.pointerDown(hold, { button: 0, pointerId: 1 });
    act(() => vi.advanceTimersByTime(2_000));
    expect(toastError).not.toHaveBeenCalled();
  });

  it("shows 'Stop alert' only while a session is active and confirms onStopSos", () => {
    const onStopSos = vi.fn();
    const { rerender } = render(
      <SosPanel {...baseProps} active={false} onStopSos={onStopSos} />,
    );
    expect(screen.queryByTestId("sos-cancel-alert")).toBeNull();
    expect(getHoldButton()).toHaveTextContent("SMS");
    expect(screen.queryByText("Save My Soul alert sent", { exact: true })).toBeNull();

    rerender(<SosPanel {...baseProps} active onStopSos={onStopSos} />);
    expect(screen.getByText("Alert active", { exact: true })).toBeInTheDocument();
    expect(screen.getByTestId("sos-status-label")).toHaveTextContent(
      "Alert active",
    );
    expect(screen.getAllByText("You can stop this alert.")).toHaveLength(1);
    const cancel = screen.getByRole("button", {
      name: "Stop Save My Soul alert",
    });
    expect(cancel).toHaveTextContent("Stop alert");
    fireEvent.click(cancel);
    const dialog = screen.getByRole("alertdialog");
    expect(
      within(dialog).getByRole("heading", {
        name: "Stop Save My Soul alert and stop sharing location?",
      }),
    ).toBeInTheDocument();
    expect(dialog).toHaveAccessibleDescription(
      "Carol will stop receiving your live location.",
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Stop alert" }));
    expect(onStopSos).toHaveBeenCalledTimes(1);
  });

  it("keeps native and web stop confirmations open while stop is pending or unresolved", async () => {
    let settleStop!: () => void;
    const onStopSos = vi.fn(() => new Promise<void>((resolve) => { settleStop = resolve; }));
    const { rerender } = render(<SosPanel {...baseProps} active onStopSos={onStopSos} />);
    fireEvent.click(screen.getByRole("button", { name: "Stop Save My Soul alert" }));
    const dialog = screen.getByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Stop alert" }));
    expect(onStopSos).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("alertdialog")).toBeVisible();
    // Simulate stopBusy while promise is in flight: Escape alone cannot dismiss.
    rerender(<SosPanel {...baseProps} active stopBusy onStopSos={onStopSos} />);
    fireEvent.keyDown(screen.getByRole("alertdialog"), { key: "Escape" });
    expect(screen.getByRole("alertdialog")).toBeVisible();
    await act(async () => { settleStop(); });
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("disables 'Stop alert' and shows a spinner while stopping", () => {
    const onStopSos = vi.fn();
    render(<SosPanel {...baseProps} active stopBusy onStopSos={onStopSos} />);
    const cancel = screen.getByTestId("sos-cancel-alert");
    expect(cancel).toBeDisabled();
    expect(cancel).toHaveTextContent("Stopping");
    fireEvent.click(cancel);
    expect(onStopSos).not.toHaveBeenCalled();
  });

  it("returns the core to SMS once the session is no longer active (external revoke sync)", () => {
    const { rerender } = render(<SosPanel {...baseProps} active />);
    expect(screen.getByText("Alert active", { exact: true })).toBeInTheDocument();
    rerender(<SosPanel {...baseProps} active={false} />);
    expect(getHoldButton()).toHaveTextContent("SMS");
    expect(screen.getByTestId("sos-status-label")).toHaveTextContent(
      "Hold 2 seconds",
    );
    expect(screen.queryByTestId("sos-cancel-alert")).toBeNull();
  });

  it("keeps the emergency call control removed in idle and active states", () => {
    const { rerender } = render(<SosPanel {...baseProps} active={false} />);
    expect(screen.queryByTestId("sos-emergency-actions")).toBeNull();
    rerender(<SosPanel {...baseProps} active />);
    expect(screen.queryByTestId("sos-emergency-actions")).toBeNull();
  });

  it("keeps the SOS action in one centered stack on large screens", () => {
    const { container } = render(<SosPanel {...baseProps} />);
    expect(container.querySelector('[class*="lg:grid-cols-"]')).toBeNull();
    expect(container.querySelector('[class*="lg:grid-cols_"]')).toBeNull();
  });
});

describe("SosPanel — shell header contract", () => {
  it("renders inside the shell instead of a fullscreen overlay", () => {
    render(<SosPanel {...baseProps} />);
    const screenEl = screen.getByTestId("sms-safety-screen");

    expect(screenEl.className).not.toMatch(/\bfixed\b/);
    expect(screenEl.className).not.toMatch(/\binset-0\b/);
    expect(screenEl.className).not.toMatch(/\bz-\[/);
    expect(screenEl.className).not.toMatch(/\b(min-)?h-\[100dvh\]/);
  });

  it("titles the screen SMS", () => {
    render(<SosPanel {...baseProps} />);

    expect(
      screen.getByRole("heading", { level: 1, name: "Save My Soul alert" }),
    ).toBeInTheDocument();
  });

  it("keeps the contacts action reachable in the emergency contacts row", () => {
    const onEditContacts = vi.fn();
    render(<SosPanel {...baseProps} onEditContacts={onEditContacts} />);

    fireEvent.click(
      screen.getByRole("button", { name: "Edit emergency contacts" }),
    );
    expect(onEditContacts).toHaveBeenCalledTimes(1);
  });

  it("exposes no in-content back control — the top bar owns back", () => {
    render(<SosPanel {...baseProps} />);

    expect(screen.queryByRole("button", { name: /^back/i })).toBeNull();
    expect(screen.queryByLabelText("Back to Location")).toBeNull();
  });

  it("does not render a body Cancel control; top shell owns back", () => {
    const onClose = vi.fn();
    render(<SosPanel {...baseProps} onClose={onClose} />);

    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("declares no inline <style> block — motion lives in globals.css", () => {
    const { container } = render(<SosPanel {...baseProps} />);
    expect(container.querySelector("style")).toBeNull();
  });
});

describe("SosPanel — no editing while the alert is live", () => {
  it("closes every way of editing the message while the alert is live", () => {
    render(<SosPanel {...baseProps} active />);

    expect(screen.queryByRole("button", { name: "Need help now" })).toBeNull();
    expect(screen.queryByRole("button", { name: "I'm not safe" })).toBeNull();
    expect(
      screen.queryByRole("textbox", { name: "Or write your own" }),
    ).toBeNull();
    expect(screen.getByTestId("sos-cancel-alert")).toBeTruthy();
  });

  it("leaves the message editable when nothing is live", () => {
    render(<SosPanel {...baseProps} />);

    expect(
      screen.getByRole("button", { name: "Need help now" }),
    ).not.toBeDisabled();
    expect(screen.queryByTestId("sos-sent-message")).toBeNull();
  });
});

describe("SosPanel — readiness predicate", () => {
  const keyed = recipient({
    userId: "u2",
    displayName: "Dev",
    phoneVerified: false,
    keyId: "k2",
    publicKeyJwk: { kty: "EC" },
    canReceiveLocation: true,
  });

  it("sends to a keyed connected contact without a verified phone", async () => {
    const onTrigger = vi.fn();
    render(
      <SosPanel
        {...baseProps}
        recipients={[keyed]}
        isRecipientShareReady={isSosShareReadyRecipient}
        onTrigger={onTrigger}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Need help now" }));
    const hold = getHoldButton();
    expect(hold).toBeEnabled();
    fireEvent.pointerDown(hold, { button: 0, pointerId: 1 });
    await act(async () => vi.advanceTimersByTime(2_000));
    expect(onTrigger).toHaveBeenCalledTimes(1);
  });

  it("the Location page hands the SOS rule to the panel through the hub", () => {
    const page = fs.readFileSync(
      path.resolve(__dirname, "../../../../app/one/location/page.tsx"),
      "utf8",
    );
    const hub = fs.readFileSync(
      path.resolve(__dirname, "../location-redesign-hub.tsx"),
      "utf8",
    );
    expect(page).toContain(
      "isSosRecipientShareReady: isSosShareReadyRecipient",
    );
    const panelProps = hub.slice(hub.indexOf("<SosPanel"));
    expect(panelProps).toContain(
      "vm.isSosRecipientShareReady ?? vm.isRecipientShareReady",
    );
  });

  it("keeps the verified local emergency call link reachable even when emergency contacts are configured", () => {
    render(
      <SosPanel
        {...baseProps}
        recipients={[keyed]}
        contactCount={1}
        emergency={{
          countryCode: "IN",
          countryName: "India",
          number: "112",
          source: "detected",
        }}
        emergencyStatus="ready"
      />,
    );

    const dialLink = screen.getByRole("link", { name: /112/ });
    expect(dialLink).toHaveAttribute("href", "tel:112");
    expect(dialLink.querySelector("svg")).not.toBeNull();
    expect(
      screen.queryByText("Includes your exact live location until you stop."),
    ).toBeNull();
  });

  it("shows a clickable overflow hyperlink and opens a dialog listing all recipients when more than two contacts exist", () => {
    const fourContacts = ["Alice", "Bob", "Carol", "Dave"].map((displayName, index) => ({
      ...keyed,
      userId: `u_${index}`,
      displayName,
    }));
    render(<SosPanel {...baseProps} recipients={fourContacts} contactCount={4} />);
    const moreLink = screen.getByRole("button", { name: "2 more" });
    expect(moreLink).toBeVisible();
    fireEvent.click(moreLink);
    const dialog = screen.getByRole("dialog", { name: "Emergency contacts" });
    for (const name of ["Alice", "Bob", "Carol", "Dave"]) {
      expect(within(dialog).getByText(name)).toBeVisible();
    }
  });

  it("keeps the confirmed emergency number row in native sections with contacts and during an active alert", () => {
    const emergency = {
      countryCode: "IN",
      countryName: "India",
      number: "112",
      source: "detected" as const,
    };

    const { rerender } = render(
      <SosPanel
        {...baseProps}
        recipients={[keyed]}
        contactCount={1}
        emergency={emergency}
        emergencyStatus="ready"
      />,
    );

    expect(nativeSections).toHaveBeenLastCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          key: "activation",
          rows: expect.arrayContaining([
            expect.objectContaining({
              key: "call",
              label: "Dial 112",
              detail: "India",
            }),
          ]),
        }),
      ]),
    );

    rerender(
      <SosPanel
        {...baseProps}
        recipients={[keyed]}
        contactCount={1}
        active
        dispatchStatus="sent"
        emergency={emergency}
        emergencyStatus="ready"
      />,
    );

    expect(nativeSections).toHaveBeenLastCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          key: "close",
          rows: expect.arrayContaining([
            expect.objectContaining({
              key: "call",
              label: "Dial 112",
              detail: "India",
            }),
          ]),
        }),
      ]),
    );

    // Negative control: unconfirmed / absent emergency number must not invent a native dial row.
    rerender(
      <SosPanel
        {...baseProps}
        recipients={[keyed]}
        contactCount={1}
        active
        dispatchStatus="sent"
        emergency={null}
        emergencyStatus="idle"
      />,
    );
    const activeCloseSection = (
      nativeSections.mock.lastCall?.[0] as Array<{ key: string; rows: Array<{ key: string }> }>
    ).find((section) => section.key === "close");
    expect(activeCloseSection?.rows.some((row) => row.key === "call")).toBe(false);
  });

  it("keeps the emergency dial link visible when an alert fails, is sent, unconfirmed, or pending", () => {
    const emergency = {
      countryCode: "US",
      countryName: "United States",
      number: "911",
      source: "detected" as const,
    };

    const states: Array<Partial<Parameters<typeof SosPanel>[0]>> = [
      { active: true, dispatchStatus: "sent" },
      { active: true, dispatchStatus: "failed" },
      { active: false, dispatchStatus: "failed" },
      { active: true, dispatchStatus: "unconfirmed" },
      { busy: true, active: false, dispatchStatus: "sending" },
    ];

    const { rerender } = render(
      <SosPanel
        {...baseProps}
        recipients={[keyed]}
        contactCount={1}
        emergency={emergency}
        emergencyStatus="ready"
      />,
    );

    for (const override of states) {
      rerender(
        <SosPanel
          {...baseProps}
          recipients={[keyed]}
          contactCount={1}
          emergency={emergency}
          emergencyStatus="ready"
          {...override}
        />,
      );
      const dialLink = screen.getByRole("link", { name: "Dial 911" });
      expect(dialLink).toHaveAttribute("href", "tel:911");
    }
  });

  it("keeps the emergency dial link or local fallback visible when no contacts are configured", () => {
    const { rerender } = render(
      <SosPanel
        {...baseProps}
        recipients={[]}
        contactCount={0}
        emergency={{
          countryCode: "US",
          countryName: "United States",
          number: "911",
          source: "detected",
        }}
        emergencyStatus="ready"
      />,
    );

    expect(screen.getByRole("link", { name: "Dial 911" })).toHaveAttribute("href", "tel:911");

    rerender(
      <SosPanel
        {...baseProps}
        recipients={[]}
        contactCount={0}
        emergency={null}
        emergencyStatus="idle"
      />,
    );

    expect(screen.queryByRole("link", { name: /Dial / })).toBeNull();
    expect(screen.getByTestId("sms-local-emergency-guidance")).toHaveTextContent(
      "In an emergency, call your local emergency number.",
    );
  });
});
