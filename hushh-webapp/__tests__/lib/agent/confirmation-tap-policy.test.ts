import { afterEach, describe, expect, it, vi } from "vitest";

import { APPROVAL_POLICY } from "@/lib/agent/approval-policy";
import {
  alwaysAllowToTurnOff,
  confirmAlwaysAllowed,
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

  it("requires fresh opt-in even for valid device-local grants", () => {
    const everything = ["connect_requests", "circle_messages", "emergency_contacts", "money", ...Object.keys(APPROVAL_POLICY)];
    window.localStorage.setItem("one_always_allow_v1:tampered", JSON.stringify(everything));
    expect(readAlwaysAllow("tampered")).toEqual([]);
    setAlwaysAllow("tampered", "money" as never, true);
    const covered = Object.keys(APPROVAL_POLICY).filter((id) => isAlwaysAllowed("tampered", id));
    expect(covered).toEqual([]);
  });

  it("reads a typed request to stop, and nothing else", () => {
    const off = alwaysAllowToTurnOff;
    expect(off("stop auto-approving connection requests")).toBe("connect_requests");
    expect(off("Turn off always allow for direct messages.")).toBe("direct_messages");
    expect(off("stop auto-approving")).toBe("all");
    // This one is a Location setting about requests from other people.
    expect(off("stop auto-approving location requests")).toBeNull();
    expect(off("stop auto-approving connection requests from Ankit")).toBeNull();
  });
});

vi.mock("@/lib/services/chat-approvals", () => {
  const records = new Map<string, { revision: number; allowed: string[] }>();
  return { chatApprovals: async (owner: string, patch?: { category: string; enabled: boolean; revision: number }) => {
    const current = records.get(owner) ?? { revision: 0, allowed: [] };
    if (!patch) return current;
    if (current.revision !== patch.revision) throw new Error("stale");
    const next = new Set(current.allowed);
    if (patch.category === "all" && !patch.enabled) next.clear();
    else if (patch.enabled) next.add(patch.category);
    else next.delete(patch.category);
    const record = { revision: current.revision + 1, allowed: [...next] };
    records.set(owner, record);
    return record;
  } };
});

it("revokes every remote grant on a fresh device without allowing blanket opt-in", async () => {
  const { chatApprovals } = await import("@/lib/services/chat-approvals");
  const owner = "fresh-device";
  await chatApprovals(owner, { revision: 0, category: "info_requests", enabled: true });
  await chatApprovals(owner, { revision: 1, category: "direct_messages", enabled: true });
  expect(readAlwaysAllow(owner)).toEqual([]);
  expect(await setAlwaysAllow(owner, "all", true)).toBe(false);
  expect(await setAlwaysAllow(owner, "all", false)).toBe(true);
  expect(await chatApprovals(owner)).toEqual({ revision: 3, allowed: [] });
});

it.each([
  ["connect_requests", "connect.send_request"],
  ["connect_requests", "people.profile.connect"],
  ["info_requests", "consent.request"],
  ["info_requests", "ria.client_workspace.request_access"],
  ["location_requests", "location.send_request"],
  ["direct_messages", "messages.send_direct"],
] as const)("rechecks %s across devices before %s", async (category, action) => {
  const { chatApprovals } = await import("@/lib/services/chat-approvals");
  const owner = "test-" + action;
  expect(await setAlwaysAllow(owner, category, true)).toBe(true);
  expect(await confirmAlwaysAllowed(owner, action)).toBe(true);
  expect(await confirmAlwaysAllowed(owner, "unknown")).toBe(false);
  expect(await confirmAlwaysAllowed(owner, "location.share_selected")).toBe(false);
  await chatApprovals(owner, { revision: 1, category, enabled: false });
  expect(await confirmAlwaysAllowed(owner, action)).toBe(false);
  expect(readAlwaysAllow(owner)).toEqual([]);
});
