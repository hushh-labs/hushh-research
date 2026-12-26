import { afterEach, describe, expect, it, vi } from "vitest";
import { usesLocationChildConversation } from "@/lib/agent/main-chat-location-conversation";
import {
  clearInAppChatSelection,
  rememberInAppChat,
  selectedInAppChat,
} from "@/lib/agent/in-app-chat-selection";
import { resolveMainLocationChoices } from "@/lib/agent/main-chat-location";
import { OneLocationService } from "@/lib/one-location/service";

describe("Wave 6 One Chat Location & Thread Persistence regressions", () => {
  afterEach(() => {
    clearInAppChatSelection();
    vi.restoreAllMocks();
  });

  it("includes check_in in usesLocationChildConversation so typed Cancel settles PrivateCheckIn", () => {
    expect(usesLocationChildConversation("check_in")).toBe(true);
    expect(usesLocationChildConversation("checkout_nearby")).toBe(true);
    expect(usesLocationChildConversation("share_public")).toBe(true);
  });

  it("keeps deliberate opens local to the active view and clears old reload pointers", async () => {
    rememberInAppChat("owner-1", "thread-abc");
    expect(selectedInAppChat("owner-1")).toBe("thread-abc");
    expect(window.sessionStorage.getItem("hushh:one:active-chat:owner-1")).toBeNull();

    // An earlier client may have left this pointer behind before F5.
    window.sessionStorage.setItem("hushh:one:active-chat:owner-1", "thread-abc");
    vi.spyOn(window.performance, "getEntriesByType").mockReturnValue([
      { type: "reload" } as PerformanceNavigationTiming,
    ]);
    vi.resetModules();
    const reloaded = await import("@/lib/agent/in-app-chat-selection");
    expect(reloaded.selectedInAppChat("owner-1")).toBeNull();

    reloaded.clearInAppChatSelection("owner-1");
    expect(reloaded.selectedInAppChat("owner-1")).toBeNull();
    expect(window.sessionStorage.getItem("hushh:one:active-chat:owner-1")).toBeNull();
  });

  it("distinguishes missing circle and empty circle before asking duration", async () => {
    vi.spyOn(OneLocationService, "listCircles").mockResolvedValue([
      {
        id: "c-empty",
        name: "Contacts",
        kind: "friends",
        role: "owner",
        memberCount: 1,
        systemKind: null,
      },
      {
        id: "c-active",
        name: "Family",
        kind: "family",
        role: "owner",
        memberCount: 3,
        systemKind: null,
      },
    ] as never);
    vi.spyOn(OneLocationService, "listRecipientsPage").mockResolvedValue({
      items: [],
      hasMore: false,
      page: 1,
      limit: 50,
      total: 0,
    } as never);

    const loadState = vi.fn(async () => ({
      ownerGrants: [],
      receivedGrants: [],
      requests: [],
      circles: [],
      publicInvites: [],
      recipients: [],
    })) as never;

    const missingChoices = await resolveMainLocationChoices({
      token: "tok",
      ownerId: "owner-1",
      loadState,
      proposal: { id: "p1", action: "share_live", circles: ["Temp Test"] },
    });
    expect(missingChoices[0]?.targets).toEqual([]);
    expect(missingChoices[0]?.unavailableReason).toMatch(/don’t have a Circle named Temp Test/i);

    const emptyChoices = await resolveMainLocationChoices({
      token: "tok",
      ownerId: "owner-1",
      loadState,
      proposal: { id: "p2", action: "share_live", circles: ["Contacts"] },
    });
    expect(emptyChoices[0]?.targets).toEqual([]);
    expect(emptyChoices[0]?.unavailableReason).toMatch(/Contacts doesn’t have any other members yet/i);
  });
});
