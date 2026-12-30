import { afterEach, describe, expect, it, vi } from "vitest";

const first = "13230b09-0345-453a-b126-b5a5cb2d57dd";
const second = "14f2552b-73b3-4926-950f-ff0b895a9839";
const reload = () => {
  vi.resetModules();
  return import("@/lib/agent/in-app-chat-selection");
};

describe("Chat selection in one browser tab", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    window.sessionStorage.clear();
  });

  it("retains only an opaque pointer through reload and the vault unlock redirect", async () => {
    const chat = await reload();
    expect(chat.selectedInAppChat("owner-a")).toBeNull();
    chat.rememberInAppChat("owner-a", first);
    chat.rememberInAppChat("owner-a", second);
    expect(window.sessionStorage.length).toBe(1);
    const key = window.sessionStorage.key(0)!;
    expect(key).not.toContain("owner-a");
    expect(window.sessionStorage.getItem(key)).toBe(second);
    window.dispatchEvent(new Event("pagehide"));
    vi.spyOn(window.performance, "getEntriesByType").mockReturnValue([
      { type: "navigate" } as PerformanceNavigationTiming,
    ]);
    const unlocked = await reload();
    expect(unlocked.selectedInAppChat("owner-b")).toBeNull();
    expect(unlocked.selectedInAppChat("owner-a")).toBe(second);
    unlocked.rememberInAppChat("owner-a", null);
    expect((await reload()).selectedInAppChat("owner-a")).toBeNull();
  });

  it("clears a stale thread for its owner and all selections on sign-out", async () => {
    const chat = await reload();
    window.sessionStorage.setItem("unrelated", "keep");
    chat.rememberInAppChat("owner-a", first);
    chat.rememberInAppChat("owner-b", second);
    chat.clearInAppChatSelection("owner-a");
    const unlocked = await reload();
    expect(unlocked.selectedInAppChat("owner-a")).toBeNull();
    expect(unlocked.selectedInAppChat("owner-b")).toBe(second);
    unlocked.clearInAppChatSelection();
    expect((await reload()).selectedInAppChat("owner-b")).toBeNull();
    expect(window.sessionStorage.getItem("unrelated")).toBe("keep");
  });

  it("keeps non-UUID selections in memory and drops malformed stored values", async () => {
    const chat = await reload();
    chat.rememberInAppChat("owner-a", first);
    const key = window.sessionStorage.key(0)!;
    chat.rememberInAppChat("owner-a", "temporary-chat");
    expect(chat.selectedInAppChat("owner-a")).toBe("temporary-chat");
    expect(window.sessionStorage.getItem(key)).toBeNull();
    window.sessionStorage.setItem(key, JSON.stringify({ conversationId: first }));
    expect((await reload()).selectedInAppChat("owner-a")).toBeNull();
    expect(window.sessionStorage.getItem(key)).toBeNull();
  });

  it("persists 32-hex server session ids across reload and isolates them by owner", async () => {
    const hexId = "0b1f6c1e3d4a4c8b9a516f2e7d8c9b0a";
    const chat = await reload();
    chat.rememberInAppChat("owner-a", hexId);
    const unlocked = await reload();
    expect(unlocked.selectedInAppChat("owner-a")).toBe(hexId);
    expect(unlocked.selectedInAppChat("owner-b")).toBeNull();
  });

  it("keeps navigation working without browser storage", async () => {
    const chat = await reload();
    const denied = () => { throw new DOMException("Unavailable", "SecurityError"); };
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(denied);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(denied);
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(denied);
    expect(chat.selectedInAppChat("owner-a")).toBeNull();
    chat.rememberInAppChat("owner-a", first);
    expect(chat.selectedInAppChat("owner-a")).toBe(first);
    chat.clearInAppChatSelection("owner-a");
    expect(chat.selectedInAppChat("owner-a")).toBeNull();
  });
});
