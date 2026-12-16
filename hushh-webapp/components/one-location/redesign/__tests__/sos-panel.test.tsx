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

describe("SosPanel", () => {
  it.each([
    ["hold", "wall"], ["tap", "wall"], ["hold", "monotonic"], ["tap", "monotonic"],
  ])("rejects an overdue %s when the %s clock advances before lifecycle callbacks arrive", async (mode, clock) => {
    const onTrigger = vi.fn();
    render(<SosPanel {...baseProps} onTrigger={onTrigger} />);
    fireEvent.click(screen.getByRole("button", { name: "Come get me" }));
    const send = screen.getByTestId("sos-send-custom-message");
    if (mode === "hold") fireEvent.pointerDown(send, { button: 0, pointerId: 1 });
    else fireEvent.click(send);
    await act(async () => vi.advanceTimersByTimeAsync(500));
    // Either clock must independently veto an old intent after suspension.
    const monotonicClock = clock === "monotonic"
      ? vi.spyOn(performance, "now").mockReturnValue(performance.now() + 86_400_000)
      : null;
    if (clock === "wall") vi.setSystemTime(Date.now() + 86_400_000);
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    expect(onTrigger).not.toHaveBeenCalled();
    // The expired gesture cannot become a fresh countdown through a queued click.
    fireEvent.click(send);
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    expect(onTrigger).not.toHaveBeenCalled();
    monotonicClock?.mockRestore();
    fireEvent.pointerDown(send, { button: 0, pointerId: 2 });
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    expect(onTrigger).toHaveBeenCalledExactlyOnceWith("Come get me");
  });

  it.each(["hold", "tap"])("cancels a pending %s on native background without DOM visibility events", async (mode) => {
    const onTrigger = vi.fn();
    render(<SosPanel {...baseProps} onTrigger={onTrigger} />);
    fireEvent.click(screen.getByRole("button", { name: "Come get me" }));
    const send = screen.getByTestId("sos-send-custom-message");
    if (mode === "hold") fireEvent.pointerDown(send, { button: 0, pointerId: 1 });
    else fireEvent.click(send);
    await act(async () => vi.advanceTimersByTimeAsync(500));
    act(() => appInteractionCoordinator.handleLifecycle("background"));
    await act(async () => vi.advanceTimersByTimeAsync(2_500));
    act(() => appInteractionCoordinator.handleLifecycle("active"));
    await act(async () => vi.advanceTimersByTimeAsync(2_500));
    expect(onTrigger).not.toHaveBeenCalled();
    // A late release/click from the interrupted press cannot arm a new send.
    fireEvent.pointerUp(send, { pointerId: 1 });
    fireEvent.click(send);
    await act(async () => vi.advanceTimersByTimeAsync(2_500));
    expect(onTrigger).not.toHaveBeenCalled();
    // Returning to the app requires a new deliberate gesture.
    fireEvent.pointerDown(send, { button: 0, pointerId: 2 });
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    expect(onTrigger).toHaveBeenCalledExactlyOnceWith("Come get me");
  });

  it.each(["sms", "composer"])("cancels a %s hold on lost pointer capture without arming a trailing click", async (target) => {
    const onTrigger = vi.fn();
    render(<SosPanel {...baseProps} onTrigger={onTrigger} />);
    fireEvent.click(screen.getByRole("button", { name: "Come get me" }));
    const control = target === "sms"
      ? screen.getByRole("button", { name: /press and hold for two seconds/i })
      : screen.getByTestId("sos-send-custom-message");
    fireEvent.pointerDown(control, { button: 0, pointerId: 1 });
    await act(async () => vi.advanceTimersByTimeAsync(500));
    fireEvent.lostPointerCapture(control, { pointerId: 1 });
    fireEvent.click(control);
    await act(async () => vi.advanceTimersByTimeAsync(2_500));
    expect(onTrigger).not.toHaveBeenCalled();
  });

  it("preserves a deliberate short tap when normal capture release emits lostpointercapture", async () => {
    const onTrigger = vi.fn();
    render(<SosPanel {...baseProps} onTrigger={onTrigger} />);
    fireEvent.click(screen.getByRole("button", { name: "Come get me" }));
    const send = screen.getByTestId("sos-send-custom-message");
    send.setPointerCapture = vi.fn();
    send.hasPointerCapture = vi.fn().mockReturnValue(true);
    send.releasePointerCapture = vi.fn(() => fireEvent.lostPointerCapture(send, { pointerId: 1 }));
    fireEvent.pointerDown(send, { button: 0, pointerId: 1 });
    await act(async () => vi.advanceTimersByTimeAsync(100));
    fireEvent.pointerUp(send, { pointerId: 1 });
    fireEvent.click(send);
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    expect(onTrigger).toHaveBeenCalledExactlyOnceWith("Come get me");
  });

  it("keeps the composer usable without per-person diagnostics while connected recipients reconcile", () => {
    render(<SosPanel {...baseProps} contactCount={4} isRecipientShareReady={isSosShareReadyRecipient} recipients={[
      recipient({ userId: "ready", displayName: "Ready contact", keyId: "key", publicKeyJwk: { kty: "EC" } }),
      recipient({ userId: "key-missing", displayName: "Key missing", canReceiveLocation: false }),
      recipient({ userId: "phone-missing", displayName: "Phone missing", phoneVerified: false, keyId: "key2", publicKeyJwk: { kty: "EC" } }),
    ]} />);
    expect(screen.getByText("4 contacts · Live location")).toBeInTheDocument();
    expect(screen.queryByText(/needs? attention|contacts ready|account verification|unlock once/i)).toBeNull();
    expect(screen.queryByText("Key missing")).toBeNull();
    expect(screen.queryByText("Phone missing")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Come get me" }));
    expect(screen.getByTestId("sos-send-custom-message")).toBeEnabled();
    expect(screen.queryByText(/Ready contact:/)).toBeNull();
  });

  it("allows send-time authoritative revalidation when every cached receiving key is pending", async () => {
    const onTrigger = vi.fn();
    render(<SosPanel {...baseProps} recipients={[
      recipient({ userId: "first", displayName: "First contact", canReceiveLocation: false }),
      recipient({ userId: "second", displayName: "Second contact", canReceiveLocation: false, phoneVerified: false }),
    ]} isRecipientShareReady={isSosShareReadyRecipient} onTrigger={onTrigger} />);
    expect(screen.queryByText(/needs? attention|unlock once|First contact|Second contact/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Come get me" }));
    const send = screen.getByTestId("sos-send-custom-message");
    expect(send).toBeEnabled();
    fireEvent.click(send);
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    expect(onTrigger).toHaveBeenCalledExactlyOnceWith("Come get me");
    expect(screen.queryByText("Alert active")).toBeNull();
  });

  it("keeps Stop available if the circle becomes empty during an active alert", () => {
    render(<SosPanel {...baseProps} active recipients={[]} />);
    expect(screen.getByRole("button", { name: "Stop SMS alert" })).toBeEnabled();
  });

  it("keeps a known selected Circle sendable while the recipient projection is loading", () => {
    render(<SosPanel {...baseProps} recipients={[]} contactCount={2} recipientsLoading />);
    fireEvent.click(screen.getByRole("button", { name: "Come get me" }));
    expect(screen.getByTestId("sos-send-custom-message")).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Add emergency contacts" })).toBeNull();
  });

  it("cancels a keyboard hold when focus leaves the button", () => {
    const onTrigger = vi.fn();
    render(<SosPanel {...baseProps} onTrigger={onTrigger} />);
    fireEvent.click(screen.getByRole("button", { name: "Come get me" }));
    const send = screen.getByTestId("sos-send-custom-message");
    fireEvent.keyDown(send, { key: " " });
    act(() => vi.advanceTimersByTime(500));
    fireEvent.blur(send);
    act(() => vi.advanceTimersByTime(2_000));
    expect(onTrigger).not.toHaveBeenCalled();
  });
  it.each(["pointer", "keyboard"])("sends a preset through a two-second %s Send hold exactly once even after late release", async (mode) => {
    const onTrigger = vi.fn().mockResolvedValue(undefined);
    const onPrepareSend = vi.fn<(signal: AbortSignal) => void>();
    render(<SosPanel {...baseProps} contactCount={8} onTrigger={onTrigger} onPrepareSend={onPrepareSend} />);
    expect(screen.getByText("8 contacts · Live location")).toBeInTheDocument();
    expect(screen.getByText("Choose or type a message")).toBeInTheDocument();
    expect(screen.queryByText("Pick a quick message.")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Come get me" }));
    const send = screen.getByTestId("sos-send-custom-message");
    if (mode === "pointer") fireEvent.pointerDown(send, { button: 0, pointerId: 1 });
    else fireEvent.keyDown(send, { key: " " });
    expect(onPrepareSend).toHaveBeenCalledTimes(1);
    expect(onPrepareSend.mock.calls[0][0].aborted).toBe(false);
    act(() => vi.advanceTimersByTime(1_999));
    expect(onTrigger).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTime(1));
    expect(onTrigger).toHaveBeenCalledWith("Come get me");
    await act(async () => vi.advanceTimersByTime(2_000));
    if (mode === "pointer") {
      fireEvent.pointerUp(send, { pointerId: 1 });
      fireEvent.click(send);
    } else fireEvent.keyUp(send, { key: " " });
    await act(async () => vi.advanceTimersByTime(2_000));
    expect(onTrigger).toHaveBeenCalledTimes(1);
  });

  it.each(["Enter", " "])("starts and cancels a countdown using a short %s keyboard press", (key) => {
    const onTrigger = vi.fn();
    render(<SosPanel {...baseProps} onTrigger={onTrigger} />);
    fireEvent.click(screen.getByRole("button", { name: "Come get me" }));
    const send = screen.getByTestId("sos-send-custom-message");
    fireEvent.keyDown(send, { key });
    fireEvent.keyUp(send, { key });
    expect(send).toHaveTextContent("Cancel");
    act(() => vi.advanceTimersByTime(500));
    fireEvent.keyDown(send, { key });
    fireEvent.keyUp(send, { key });
    act(() => vi.advanceTimersByTime(2_000));
    expect(onTrigger).not.toHaveBeenCalled();
    expect(send).toHaveTextContent("Send");
  });

  it("cancels preparation and sending when a pointer hold is interrupted", () => {
    const onTrigger = vi.fn();
    const onPrepareSend = vi.fn<(signal: AbortSignal) => void>();
    render(<SosPanel {...baseProps} onTrigger={onTrigger} onPrepareSend={onPrepareSend} />);
    fireEvent.click(screen.getByRole("button", { name: "Come get me" }));
    const send = screen.getByTestId("sos-send-custom-message");
    fireEvent.pointerDown(send, { button: 0, pointerId: 1 });
    act(() => vi.advanceTimersByTime(1_500));
    fireEvent.pointerUp(send, { pointerId: 1 });
    fireEvent.click(send);
    act(() => vi.advanceTimersByTime(3_000));
    expect(onPrepareSend).toHaveBeenCalledTimes(1);
    expect(onPrepareSend.mock.calls[0][0].aborted).toBe(true);
    expect(onTrigger).not.toHaveBeenCalled();
  });

  it("renders the Save My Soul workflow without an emergency call control", () => {
    render(<SosPanel {...baseProps} />);

    expect(
      screen.getByRole("heading", { level: 1, name: "Save My Soul" }),
    ).toBeInTheDocument();
    expect(screen.getByText("1 contact · Live location")).toBeInTheDocument();
    expect(screen.queryByText(/Call 112/i)).toBeNull();
    expect(screen.queryByTestId("sos-emergency-actions")).toBeNull();
    expect(screen.queryByText(/voice note/i)).toBeNull();
  });

  it("does not send when the hold is released before two seconds", () => {
    const onTrigger = vi.fn();
    render(<SosPanel {...baseProps} onTrigger={onTrigger} />);
    const hold = screen.getByRole("button", {
      name: /press and hold for two seconds/i,
    });

    fireEvent.pointerDown(hold, { button: 0, pointerId: 1 });
    act(() => vi.advanceTimersByTime(1_500));
    fireEvent.pointerUp(hold, { pointerId: 1 });
    act(() => vi.advanceTimersByTime(1_000));

    expect(onTrigger).not.toHaveBeenCalled();
  });

  it("sends exactly once after a continuous two-second hold", () => {
    const onTrigger = vi.fn();
    render(<SosPanel {...baseProps} onTrigger={onTrigger} />);
    const hold = screen.getByRole("button", {
      name: /press and hold for two seconds/i,
    });

    fireEvent.pointerDown(hold, { button: 0, pointerId: 1 });
    act(() => vi.advanceTimersByTime(2_000));
    fireEvent.pointerUp(hold, { pointerId: 1 });
    act(() => vi.advanceTimersByTime(2_000));

    expect(onTrigger).toHaveBeenCalledTimes(1);
    expect(onTrigger).toHaveBeenCalledWith(null);
  });

  it("stays pressable when the trigger bails out without ever going busy", async () => {
    // Regression: handleTriggerSos returns early on a blocked permission, an
    // empty SMS contact list, or an incident that is already live -- all before
    // it sets `busy`. The panel's reset effect only runs on a busy true -> false
    // edge, so nothing released the fired latch: `progress` stayed at 1, the
    // ring showed a frozen countdown with the radar pulse running, and every
    // later press was silently ignored until the screen was remounted.
    const onTrigger = vi.fn().mockResolvedValue(undefined);
    render(<SosPanel {...baseProps} onTrigger={onTrigger} />);
    const hold = screen.getByRole("button", {
      name: /press and hold for two seconds/i,
    });

    fireEvent.pointerDown(hold, { button: 0, pointerId: 1 });
    act(() => vi.advanceTimersByTime(2_000));
    fireEvent.pointerUp(hold, { pointerId: 1 });
    expect(onTrigger).toHaveBeenCalledTimes(1);

    // Let the trigger promise settle so the latch is released.
    await act(async () => {
      await Promise.resolve();
    });

    // The ring must be back to its resting label, not a stuck countdown.
    expect(screen.getByTestId("sos-status-label")).toHaveTextContent(
      "Hold 2 seconds",
    );

    fireEvent.pointerDown(hold, { button: 0, pointerId: 2 });
    act(() => vi.advanceTimersByTime(2_000));
    fireEvent.pointerUp(hold, { pointerId: 2 });

    expect(onTrigger).toHaveBeenCalledTimes(2);
  });

  it.each(["Enter", " "])("suppresses repeated %s activation after a completed hold returns without an active alert", async (key) => {
    const onTrigger = vi.fn().mockResolvedValue(undefined);
    render(<SosPanel {...baseProps} onTrigger={onTrigger} />);
    fireEvent.click(screen.getByRole("button", { name: "I'm not safe" }));
    const send = screen.getByTestId("sos-send-custom-message");
    fireEvent.keyDown(send, { key });
    await act(async () => { vi.advanceTimersByTime(2_000); });
    expect(onTrigger).toHaveBeenCalledTimes(1);
    // Browsers use an unprevented repeated Enter keydown to click again.
    expect(fireEvent.keyDown(send, { key, repeat: true })).toBe(false);
    act(() => vi.advanceTimersByTime(2_000));
    fireEvent.keyUp(send, { key });
    expect(onTrigger).toHaveBeenCalledTimes(1);
  });

  it("keeps typed messages staged until either send hold completes", () => {
    const onTrigger = vi.fn();
    render(<SosPanel {...baseProps} onTrigger={onTrigger} />);

    fireEvent.change(screen.getByLabelText("Or write your own"), {
      target: { value: "Emergency" },
    });

    expect(screen.getByTestId("sos-send-custom-message")).toBeEnabled();
    expect(onTrigger).not.toHaveBeenCalled();

    const hold = screen.getByRole("button", {
      name: /press and hold for two seconds/i,
    });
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
    const hold = screen.getByRole("button", {
      name: /press and hold for two seconds/i,
    });
    fireEvent.pointerDown(hold, { button: 0, pointerId: 1 });
    act(() => vi.advanceTimersByTime(2_000));
    expect(onTrigger).toHaveBeenCalledWith("I'm not safe");

    fireEvent.click(
      screen.getByRole("button", { name: "Edit emergency contacts" }),
    );
    expect(onEditContacts).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
  });

  it("populates one editable message from presets and enables Send", () => {
    const onTrigger = vi.fn();
    render(<SosPanel {...baseProps} onTrigger={onTrigger} />);
    const composer = screen.getByRole("textbox", { name: "Or write your own" });
    const send = screen.getByTestId("sos-send-custom-message");

    fireEvent.click(screen.getByRole("button", { name: "I'm not safe" }));
    expect(screen.getByRole("button", { name: "I'm not safe" })).toHaveAttribute("aria-pressed", "true");
    expect(composer).toHaveValue("I'm not safe");
    expect(send).toBeEnabled();

    fireEvent.change(composer, { target: { value: "Please call me" } });
    expect(screen.getByRole("button", { name: "I'm not safe" })).toHaveAttribute("aria-pressed", "false");
    expect(send).toBeEnabled();
    expect(onTrigger).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Come get me" }));
    expect(composer).toHaveValue("Come get me");
    expect(send).toBeEnabled();
    expect(screen.getByRole("button", { name: "Come get me" })).toHaveAttribute("aria-pressed", "true");
  });

  it("counts the message to 140 characters and fails closed above the limit", () => {
    render(<SosPanel {...baseProps} />);

    // The design keeps one always-visible field; there is no separate
    // "write a message" toggle to open first.
    const composer = screen.getByRole("textbox", { name: "Or write your own" });
    const send = screen.getByTestId("sos-send-custom-message");
    const hold = screen.getByRole("button", {
      name: /press and hold for two seconds/i,
    });

    // An empty field is a valid alert: the payload is the location.
    expect(screen.getByText("0/140")).toBeInTheDocument();
    expect(send).toBeDisabled();
    expect(hold).toBeEnabled();
    expect(send).toBeDisabled();

    fireEvent.change(composer, { target: { value: "a".repeat(140) } });
    expect(screen.getByText("140/140")).toBeInTheDocument();
    expect(hold).toBeEnabled();
    expect(send).toBeEnabled();
    expect(screen.queryByText("Message is too long")).toBeNull();

    fireEvent.change(composer, { target: { value: "a".repeat(141) } });
    expect(screen.getByText("141/140")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Message is too long",
    );
    expect(hold).toBeDisabled();
    expect(send).toBeDisabled();

    // Picking a preset clears the over-length custom text and its error.
    fireEvent.click(screen.getByRole("button", { name: "Come get me" }));
    expect(composer).toHaveValue("Come get me");
    expect(hold).toBeEnabled();
    expect(send).toBeEnabled();
  });

  it("sends a valid custom short message exactly once after holding Send", () => {
    const onTrigger = vi.fn();
    render(<SosPanel {...baseProps} onTrigger={onTrigger} />);

    fireEvent.change(screen.getByRole("textbox", { name: "Or write your own" }), {
      target: { value: "  Meet me by the north entrance.  " },
    });

    const send = screen.getByTestId("sos-send-custom-message");
    fireEvent.pointerDown(send, { button: 0, pointerId: 1 });
    act(() => vi.advanceTimersByTime(2_000));
    fireEvent.pointerUp(send, { pointerId: 1 });
    act(() => vi.advanceTimersByTime(2_000));

    expect(onTrigger).toHaveBeenCalledTimes(1);
    expect(onTrigger).toHaveBeenCalledWith("Meet me by the north entrance.");
  });

  it.each(["sms", "composer"] as const)("shows hold progress only on the pressed %s control and clears it on release", (target) => {
    render(<SosPanel {...baseProps} />);
    fireEvent.change(screen.getByRole("textbox", { name: "Or write your own" }), {
      target: { value: "Help me" },
    });
    const control = target === "sms"
      ? screen.getByRole("button", { name: /press and hold for two seconds/i })
      : screen.getByTestId("sos-send-custom-message");
    const activeRing = target === "sms" ? "sos-sms-progress" : "sos-send-progress";
    const inactiveRing = target === "sms" ? "sos-send-progress" : "sos-sms-progress";

    fireEvent.pointerDown(control, { button: 0, pointerId: 1 });
    act(() => vi.advanceTimersByTime(1_000));
    const ring = screen.getByTestId(activeRing);
    expect(Number(ring.getAttribute("stroke-dashoffset"))).toBeGreaterThan(40);
    expect(Number(ring.getAttribute("stroke-dashoffset"))).toBeLessThan(60);
    expect(screen.queryByTestId(inactiveRing)).toBeNull();
    if (target === "composer") {
      expect(within(control).getByTestId(activeRing)).toBeInTheDocument();
      expect(screen.getByTestId("sos-status-label")).toHaveTextContent("Hold 2 seconds");
    }
    expect(baseProps.onTrigger).not.toHaveBeenCalled();

    fireEvent.pointerUp(control, { pointerId: 1 });
    expect(screen.queryByTestId(activeRing)).toBeNull();
    act(() => vi.advanceTimersByTime(2_000));
    expect(baseProps.onTrigger).not.toHaveBeenCalled();
  });

  it("shows a countdown on Send after a tap and sends once after two seconds", () => {
    const onTrigger = vi.fn();
    render(<SosPanel {...baseProps} onTrigger={onTrigger} />);
    fireEvent.change(screen.getByRole("textbox", { name: "Or write your own" }), {
      target: { value: "Help me" },
    });
    const send = screen.getByTestId("sos-send-custom-message");

    fireEvent.click(send);
    expect(send).toHaveTextContent("Cancel");
    expect(screen.getByText(/Sending in .* Tap Cancel/)).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(1_000));
    expect(within(send).getByTestId("sos-send-progress")).toBeInTheDocument();
    expect(screen.queryByTestId("sos-sms-progress")).toBeNull();
    act(() => vi.advanceTimersByTime(999));
    expect(onTrigger).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(onTrigger).toHaveBeenCalledTimes(1);
    expect(onTrigger).toHaveBeenCalledWith("Help me");
  });

  it("lets the user cancel a tapped Send before the countdown finishes", () => {
    const onTrigger = vi.fn();
    render(<SosPanel {...baseProps} onTrigger={onTrigger} />);
    fireEvent.change(screen.getByRole("textbox", { name: "Or write your own" }), {
      target: { value: "Help me" },
    });
    const send = screen.getByTestId("sos-send-custom-message");

    fireEvent.click(send);
    act(() => vi.advanceTimersByTime(1_000));
    fireEvent.pointerDown(send, { button: 0, pointerId: 2 });
    fireEvent.pointerUp(send, { pointerId: 2 });
    fireEvent.click(send);
    expect(send).toHaveTextContent("Send");
    act(() => vi.advanceTimersByTime(2_000));
    expect(onTrigger).not.toHaveBeenCalled();
  });

  it("cancels a tapped Send when its message changes", () => {
    const onTrigger = vi.fn();
    render(<SosPanel {...baseProps} onTrigger={onTrigger} />);
    const composer = screen.getByRole("textbox", { name: "Or write your own" });
    fireEvent.change(composer, { target: { value: "First message" } });
    const send = screen.getByTestId("sos-send-custom-message");

    fireEvent.click(send);
    act(() => vi.advanceTimersByTime(1_000));
    fireEvent.change(composer, { target: { value: "Changed message" } });
    act(() => vi.advanceTimersByTime(2_000));

    expect(onTrigger).not.toHaveBeenCalled();
    expect(send).toHaveTextContent("Send");
  });

  it("cancels a tapped Send if the alert becomes unavailable", () => {
    const onTrigger = vi.fn();
    const { rerender } = render(<SosPanel {...baseProps} onTrigger={onTrigger} />);
    fireEvent.change(screen.getByRole("textbox", { name: "Or write your own" }), {
      target: { value: "Help me" },
    });
    fireEvent.click(screen.getByTestId("sos-send-custom-message"));

    rerender(<SosPanel {...baseProps} onTrigger={onTrigger} busy />);
    act(() => vi.advanceTimersByTime(2_000));
    expect(onTrigger).not.toHaveBeenCalled();
  });

  it("does not send after an interrupted hold without a tap", () => {
    const onTrigger = vi.fn();
    render(<SosPanel {...baseProps} onTrigger={onTrigger} />);
    fireEvent.change(screen.getByRole("textbox", { name: "Or write your own" }), {
      target: { value: "Help me" },
    });
    const send = screen.getByTestId("sos-send-custom-message");

    fireEvent.pointerDown(send, { button: 0, pointerId: 1 });
    act(() => vi.advanceTimersByTime(1_500));
    fireEvent.pointerUp(send, { pointerId: 1 });
    act(() => vi.advanceTimersByTime(1_000));
    expect(onTrigger).not.toHaveBeenCalled();
  });

  it("does not send twice when click follows a completed Send hold", () => {
    const onTrigger = vi.fn();
    render(<SosPanel {...baseProps} onTrigger={onTrigger} />);
    fireEvent.change(screen.getByRole("textbox", { name: "Or write your own" }), {
      target: { value: "Help me" },
    });
    const send = screen.getByTestId("sos-send-custom-message");

    fireEvent.pointerDown(send, { button: 0, pointerId: 1 });
    act(() => vi.advanceTimersByTime(2_000));
    fireEvent.pointerUp(send, { pointerId: 1 });
    fireEvent.click(send);
    act(() => vi.advanceTimersByTime(2_000));

    expect(onTrigger).toHaveBeenCalledTimes(1);
  });

  it("supports a two-second keyboard hold on Send", () => {
    const onTrigger = vi.fn();
    render(<SosPanel {...baseProps} onTrigger={onTrigger} />);
    fireEvent.change(screen.getByRole("textbox", { name: "Or write your own" }), {
      target: { value: "Please help" },
    });
    const send = screen.getByTestId("sos-send-custom-message");

    fireEvent.keyDown(send, { key: " " });
    act(() => vi.advanceTimersByTime(2_000));
    fireEvent.keyUp(send, { key: " " });

    expect(onTrigger).toHaveBeenCalledTimes(1);
    expect(onTrigger).toHaveBeenCalledWith("Please help");
  });

  it("cancels an in-flight hold when the message changes", () => {
    const onTrigger = vi.fn();
    render(<SosPanel {...baseProps} onTrigger={onTrigger} />);
    const composer = screen.getByRole("textbox", { name: "Or write your own" });
    fireEvent.change(composer, { target: { value: "First message" } });
    const send = screen.getByTestId("sos-send-custom-message");
    fireEvent.pointerDown(send, { button: 0, pointerId: 1 });
    act(() => vi.advanceTimersByTime(1_000));
    fireEvent.change(composer, { target: { value: "Changed message" } });
    act(() => vi.advanceTimersByTime(2_000));
    expect(onTrigger).not.toHaveBeenCalled();
  });

  it("fails closed and prompts to add a contact when none are ready", () => {
    const onTrigger = vi.fn();
    render(<SosPanel {...baseProps} recipients={[]} onTrigger={onTrigger} />);
    expect(screen.queryByRole("button", {
      name: /press and hold for two seconds/i,
    })).toBeNull();
    expect(screen.queryByText("No emergency contacts")).toBeNull();
    expect(screen.getByTestId("sms-empty-setup-guide")).toBeInTheDocument();
    expect(screen.getByText("How Save My Soul works")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Add emergency contacts" }),
    ).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(3_000));
    expect(onTrigger).not.toHaveBeenCalled();
    expect(toastError).not.toHaveBeenCalled();
  });

  it("shows a plain-text local emergency number reference without a call link when emergency info is available", () => {
    render(
      <SosPanel
        {...baseProps}
        recipients={[]}
        emergency={{
          countryCode: "US",
          countryName: "United States",
          number: "911",
          label: "Emergency services",
        }}
      />,
    );
    const ref = screen.getByTestId("sms-local-emergency-reference");
    expect(ref).toHaveTextContent("911");
    expect(ref).toHaveTextContent("United States");
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("does not flash the empty state while the SMS Circle roster is refreshing", () => {
    const { rerender } = render(
      <SosPanel {...baseProps} recipients={[]} recipientsLoading />,
    );

    expect(screen.getByRole("status")).toHaveTextContent(
      "Updating your SMS Circle",
    );
    expect(screen.queryByText("No emergency contacts")).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Add emergency contacts" }),
    ).toBeNull();

    rerender(<SosPanel {...baseProps} recipients={[]} recipientsLoading={false} />);
    expect(screen.queryByText("No emergency contacts")).toBeNull();
    expect(screen.getByRole("button", { name: "Add emergency contacts" })).toBeInTheDocument();
  });

  it("does not prompt to add a contact when at least one is ready", () => {
    render(<SosPanel {...baseProps} />);
    const hold = screen.getByRole("button", {
      name: /press and hold for two seconds/i,
    });
    fireEvent.pointerDown(hold, { button: 0, pointerId: 1 });
    act(() => vi.advanceTimersByTime(2_000));
    expect(toastError).not.toHaveBeenCalled();
  });

  it("shows 'Stop alert' only while a session is active and confirms onStopSos", () => {
    const onStopSos = vi.fn();
    const { rerender } = render(
      <SosPanel {...baseProps} active={false} onStopSos={onStopSos} />,
    );
    // Idle: no stop affordance, the core is the pressable SOS control.
    expect(screen.queryByTestId("sos-cancel-alert")).toBeNull();
    expect(screen.getByText("SMS")).toBeInTheDocument();
    expect(screen.queryByText("SMS alert sent", { exact: true })).toBeNull();

    // Live: the core becomes a receipt and the stop button appears.
    rerender(<SosPanel {...baseProps} active onStopSos={onStopSos} />);
    expect(screen.getByText("Alert active", { exact: true })).toBeInTheDocument();
    expect(screen.queryByText("SMS alert sent", { exact: true })).toBeNull();
    expect(screen.getByTestId("sos-status-label")).toHaveTextContent(
      "Alert active",
    );
    expect(screen.getAllByText("You can stop this alert.")).toHaveLength(1);
    const cancel = screen.getByRole("button", {
      name: "Stop SMS alert",
    });
    expect(cancel).toHaveTextContent("Stop alert");
    fireEvent.click(cancel);
    const dialog = screen.getByRole("alertdialog");
    expect(
      within(dialog).getByRole("heading", {
        name: "Stop SMS alert?",
      }),
    ).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Stop alert" }));
    expect(onStopSos).toHaveBeenCalledTimes(1);
  });

  it("disables 'Stop alert' and shows a spinner while stopping", () => {
    const onStopSos = vi.fn();
    render(<SosPanel {...baseProps} active stopBusy onStopSos={onStopSos} />);
    const cancel = screen.getByTestId("sos-cancel-alert");
    expect(cancel).toBeDisabled();
    expect(cancel).toHaveTextContent("Stopping...");
    fireEvent.click(cancel);
    expect(onStopSos).not.toHaveBeenCalled();
  });

  it("returns the core to SMS once the session is no longer active (external revoke sync)", () => {
    const { rerender } = render(<SosPanel {...baseProps} active />);
    expect(screen.getByText("Alert active", { exact: true })).toBeInTheDocument();
    // Simulate the incident being cleared elsewhere (e.g. Active shares → Stop),
    // which flips `active` back to false and must reset the SMS screen.
    rerender(<SosPanel {...baseProps} active={false} />);
    expect(screen.getByText("SMS")).toBeInTheDocument();
    expect(screen.queryByText("SMS alert sent", { exact: true })).toBeNull();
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
    // The press ring + controls must not split into a desktop grid. Width is
    // owned by the shell's AppPageShell container, not by this panel.
    expect(container.querySelector('[class*="lg:grid-cols-"]')).toBeNull();
    expect(container.querySelector('[class*="lg:grid-cols_"]')).toBeNull();
  });
});

describe("SosPanel — shell header contract", () => {
  // The regression this locks: SOS used to paint itself over the whole
  // viewport, which removed the top-bar breadcrumb and forced a second back
  // arrow into the content. Every Location task flow renders inside the shell
  // and lets the top bar own the single back control.
  it("renders inside the shell instead of a fullscreen overlay", () => {
    render(<SosPanel {...baseProps} />);
    const screenEl = screen.getByTestId("sms-safety-screen");

    expect(screenEl.className).not.toMatch(/\bfixed\b/);
    expect(screenEl.className).not.toMatch(/\binset-0\b/);
    expect(screenEl.className).not.toMatch(/\bz-\[/);
    expect(screenEl.className).not.toMatch(/\b(min-)?h-\[100dvh\]/);
  });

  it("titles the screen with the same words as its breadcrumb crumb", () => {
    render(<SosPanel {...baseProps} />);

    expect(
      screen.getByRole("heading", { level: 1, name: "Save My Soul" }),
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

    // The ways in: the two presets and the message field. Stopping the alert is
    // the only escape, so none of these may respond while an alert is out.
    expect(screen.queryByRole("button", { name: "Come get me" })).toBeNull();
    expect(screen.queryByRole("button", { name: "I'm not safe" })).toBeNull();
    expect(
      screen.queryByRole("textbox", { name: "Or write your own" }),
    ).toBeNull();
    expect(screen.getByTestId("sos-cancel-alert")).toBeTruthy();
  });

  it("leaves the message editable when nothing is live", () => {
    render(<SosPanel {...baseProps} />);

    expect(
      screen.getByRole("button", { name: "Come get me" }),
    ).not.toBeDisabled();
    expect(screen.queryByTestId("sos-sent-message")).toBeNull();
  });
});

describe("SosPanel — readiness predicate", () => {
  // The panel and sender share receiving-key readiness, independent of phone.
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
    const send = screen.getByTestId("sos-send-custom-message");
    fireEvent.click(screen.getByRole("button", { name: "Come get me" }));
    expect(send).toBeEnabled();
    fireEvent.click(send);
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
});
