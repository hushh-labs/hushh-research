import { afterEach, describe, expect, it, vi } from "vitest";

describe("Chat selection within one app launch", () => {
  afterEach(() => {
    window.sessionStorage.clear();
    vi.restoreAllMocks();
  });

  it("starts blank on a cold load and resumes only within the running app", async () => {
    vi.resetModules();
    const first = await import("@/lib/agent/in-app-chat-selection");
    expect(first.selectedInAppChat("owner-a")).toBeNull();
    first.rememberInAppChat("owner-a", "chat-1");
    expect(first.selectedInAppChat("owner-a")).toBe("chat-1");
    expect(first.selectedInAppChat("owner-b")).toBeNull();
    first.rememberInAppChat("owner-a", null);
    expect(first.selectedInAppChat("owner-a")).toBeNull();

    first.rememberInAppChat("owner-a", "chat-2");
    vi.resetModules();
    const nextLaunch = await import("@/lib/agent/in-app-chat-selection");
    expect(nextLaunch.selectedInAppChat("owner-a")).toBeNull();
  });

  it("restores the exact active conversation after full reload plus vault-unlock route bounce", async () => {
    vi.resetModules();
    const first = await import("@/lib/agent/in-app-chat-selection");
    first.rememberInAppChat("owner-a", "chat-memory-active");

    // Browser fires pagehide on full refresh, then vault-unlock redirect makes navigation type "navigate".
    window.dispatchEvent(new Event("pagehide"));
    vi.spyOn(window.performance, "getEntriesByType").mockReturnValue([
      { type: "navigate" } as PerformanceNavigationTiming,
    ]);

    vi.resetModules();
    const afterReloadAndUnlock = await import("@/lib/agent/in-app-chat-selection");
    expect(afterReloadAndUnlock.selectedInAppChat("owner-a")).toBe("chat-memory-active");

    afterReloadAndUnlock.clearInAppChatSelection();
    vi.resetModules();
    const afterSignOut = await import("@/lib/agent/in-app-chat-selection");
    expect(afterSignOut.selectedInAppChat("owner-a")).toBeNull();
  });
});
