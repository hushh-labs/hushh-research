import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ONBOARDING_RESUME_STORAGE_KEY as KEY,
  ONBOARDING_RESUME_TTL_MS as TTL,
} from "@/lib/onboarding/value-first-onboarding-state";

/** A full page load: process memory is gone, this tab's sessionStorage is not. */
async function afterPageLoad() {
  vi.resetModules();
  return import("@/lib/onboarding/value-first-onboarding-state");
}

const stored = () => JSON.parse(window.sessionStorage.getItem(KEY) ?? "null");

beforeEach(() => {
  window.sessionStorage.clear();
  window.localStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete (window as unknown as { Capacitor?: unknown }).Capacitor;
});

describe("setup resumes after a full-page sign-in redirect", () => {
  it("brings back the agent name and the step", async () => {
    const before = await afterPageLoad();
    before.updateValueFirstOnboardingDraft("owner", {
      agentName: "Jarvis",
      namePreset: "custom",
      nameAnswered: true,
      step: "connectors",
    });

    const after = await afterPageLoad();
    expect(after.getValueFirstOnboardingDraft("owner")).toMatchObject({
      agentName: "Jarvis",
      namePreset: "custom",
      nameAnswered: true,
      step: "connectors",
    });
  });

  it("stores the name and step only, never the style note or connected apps", async () => {
    const state = await afterPageLoad();
    state.updateValueFirstOnboardingDraft("owner", {
      agentName: "Max",
      step: "style",
      stylePreset: "custom",
      customStyleNote: "Call me by my private nickname",
      selectedConnectors: ["finance"],
    });

    expect(Object.keys(stored()).sort()).toEqual([
      "agentName",
      "expiresAt",
      "ownerId",
      "step",
    ]);
    expect(window.localStorage.length).toBe(0);
  });

  it("forgets the record once setup finishes", async () => {
    const state = await afterPageLoad();
    state.updateValueFirstOnboardingDraft("owner", { step: "style" });
    state.clearValueFirstOnboardingDraft("owner");

    expect(stored()).toBeNull();
    const after = await afterPageLoad();
    expect(after.getValueFirstOnboardingDraft("owner").step).toBe("name");
  });

  it("expires after 30 minutes", async () => {
    vi.useFakeTimers();
    const state = await afterPageLoad();
    state.updateValueFirstOnboardingDraft("owner", { step: "connectors" });

    vi.advanceTimersByTime(TTL - 1);
    expect(
      (await afterPageLoad()).getValueFirstOnboardingDraft("owner").step,
    ).toBe("connectors");

    vi.advanceTimersByTime(1);
    expect(
      (await afterPageLoad()).getValueFirstOnboardingDraft("owner").step,
    ).toBe("name");
    expect(stored()).toBeNull();
  });

  it("never shows one person's draft to another, and drops it", async () => {
    const state = await afterPageLoad();
    state.updateValueFirstOnboardingDraft("owner", {
      agentName: "Jarvis",
      step: "connectors",
    });

    const after = await afterPageLoad();
    expect(after.getValueFirstOnboardingDraft("someone-else")).toMatchObject({
      agentName: "One",
      step: "name",
    });
    expect(stored()).toBeNull();
  });

  it.each([
    ["not JSON", "{"],
    ["null", "null"],
    ["an unknown step", { step: "vault" }],
    ["a name the rules reject", { agentName: "<script>" }],
    ["no expiry", { expiresAt: undefined }],
    ["an expiry past the limit", { expiresAt: 8.64e15 }],
  ])("starts from the first step for %s", async (_label, change) => {
    const valid = {
      ownerId: "owner",
      agentName: "Jarvis",
      step: "connectors",
      expiresAt: Date.now() + 60_000,
    };
    window.sessionStorage.setItem(
      KEY,
      typeof change === "string" ? change : JSON.stringify({ ...valid, ...change }),
    );

    const state = await afterPageLoad();
    expect(state.getValueFirstOnboardingDraft("owner")).toMatchObject({
      agentName: "One",
      step: "name",
    });
    expect(window.sessionStorage.getItem(KEY)).toBeNull();
  });

  it("writes nothing on native, where session values fall back to localStorage", async () => {
    (window as unknown as { Capacitor: unknown }).Capacitor = {
      isNativePlatform: () => true,
    };
    const state = await afterPageLoad();
    state.updateValueFirstOnboardingDraft("owner", { step: "connectors" });

    expect(window.sessionStorage.getItem(KEY)).toBeNull();
    expect(JSON.stringify(window.localStorage)).not.toContain("connectors");
    expect(state.getValueFirstOnboardingDraft("owner").step).toBe("connectors");
  });

  it("keeps working in memory when the browser blocks storage", async () => {
    const state = await afterPageLoad();
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    state.updateValueFirstOnboardingDraft("owner", { step: "connectors" });
    expect(state.getValueFirstOnboardingDraft("owner").step).toBe("connectors");
  });
});
