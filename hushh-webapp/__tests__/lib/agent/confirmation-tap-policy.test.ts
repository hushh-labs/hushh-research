import { afterEach, describe, expect, it, vi } from "vitest";

import { APPROVAL_POLICY } from "@/lib/agent/approval-policy";
import {
  alwaysAllowToTurnOff,
  isAlwaysAllowed,
  readAlwaysAllow,
  requiresHardTapConfirmation,
  setAlwaysAllow,
} from "@/lib/agent/confirmation-tap-policy";
import * as voicePreferences from "@/lib/agent/voice-preferences";

describe("requiresHardTapConfirmation", () => {
  it("is always true for trusted_activation_required, regardless of the tap setting", () => {
    const action = {
      activation_policy: "trusted_activation_required" as const,
      execution_policy: "confirm_required" as const,
    };
    expect(requiresHardTapConfirmation(action, false)).toBe(true);
    expect(requiresHardTapConfirmation(action, true)).toBe(true);
  });

  it("is true for confirm_required only when the person turned on require_tap_confirmation", () => {
    const action = {
      activation_policy: "none" as const,
      execution_policy: "confirm_required" as const,
    };
    expect(requiresHardTapConfirmation(action, true)).toBe(true);
    expect(requiresHardTapConfirmation(action, false)).toBe(false);
  });

  it("is never true for allow_direct, even with the setting on", () => {
    // The tap preference only ever adds a confirmation to actions the
    // contract already calls risky -- it must never turn a hands-free action
    // into one that silently waits for a tap nobody was told to expect.
    const action = {
      activation_policy: "none" as const,
      execution_policy: "allow_direct" as const,
    };
    expect(requiresHardTapConfirmation(action, true)).toBe(false);
    expect(requiresHardTapConfirmation(action, false)).toBe(false);
  });

  it("is false when there is no pending action at all", () => {
    expect(requiresHardTapConfirmation(null, true)).toBe(false);
    expect(requiresHardTapConfirmation(undefined, true)).toBe(false);
  });
});

describe("Always allow", () => {
  afterEach(() => { vi.restoreAllMocks(); window.localStorage.clear(); });

  it("turns one kind on and off for one person", () => {
    expect(isAlwaysAllowed("a", "connect.send_request")).toBe(false);
    setAlwaysAllow("a", "connect_requests", true);
    expect(isAlwaysAllowed("a", "connect.send_request")).toBe(true);
    expect(isAlwaysAllowed("a", "messages.send_direct")).toBe(false);
    expect(isAlwaysAllowed("b", "connect.send_request")).toBe(false);
    expect(isAlwaysAllowed(null, "connect.send_request")).toBe(false);
    setAlwaysAllow("a", "connect_requests", false);
    expect(isAlwaysAllowed("a", "connect.send_request")).toBe(false);
  });

  it("gives way to Tap to confirm", () => {
    setAlwaysAllow("tapper", "connect_requests", true);
    vi.spyOn(voicePreferences, "readVoicePreferences").mockReturnValue({
      ...voicePreferences.readVoicePreferences(null), requireTapConfirmation: true,
    });
    expect(isAlwaysAllowed("tapper", "connect.send_request")).toBe(false);
  });

  it("ignores changed storage for every action that needs a tap", () => {
    const everything = ["connect_requests", "circle_messages", "emergency_contacts", "money", ...Object.keys(APPROVAL_POLICY)];
    window.localStorage.setItem("one_always_allow_v1:tampered", JSON.stringify(everything));
    expect(readAlwaysAllow("tampered")).toEqual(["connect_requests"]);
    setAlwaysAllow("tampered", "money" as never, true);
    const covered = Object.keys(APPROVAL_POLICY).filter((id) => isAlwaysAllowed("tampered", id));
    expect(covered).toEqual(["connect.send_request", "people.profile.connect"]);
  });

  it("reads a typed request to stop, and nothing else", () => {
    const off = (text: string) => alwaysAllowToTurnOff(text, ["connect_requests", "direct_messages"]);
    expect(off("stop auto-approving connection requests")).toEqual(["connect_requests"]);
    expect(off("Turn off always allow for direct messages.")).toEqual(["direct_messages"]);
    expect(off("stop auto-approving")).toEqual(["connect_requests", "direct_messages"]);
    expect(alwaysAllowToTurnOff("stop auto-approving", [])).toBeNull();
    // This one is a Location setting about requests from other people.
    expect(off("stop auto-approving location requests")).toBeNull();
    expect(off("stop auto-approving connection requests from Ankit")).toBeNull();
  });
});
