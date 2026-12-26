import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const runtimeMocks = vi.hoisted(() => ({
  registerSnapshot: vi.fn(async () => undefined),
  withdrawSources: vi.fn(async () => undefined),
  withdrawConversation: vi.fn(async () => undefined),
  peekPendingMessages: vi.fn(() => []),
  recordUsage: vi.fn(async () => undefined),
  trigger: vi.fn(async () => true),
  hydrateAndFlush: vi.fn(async () => false),
  flush: vi.fn(async () => true),
  waitForCommit: vi.fn(async () => undefined),
  activity: vi.fn(),
  clear: vi.fn(),
}));

vi.mock("../chat-memory-owner", () => ({
  ownerChatMemory: vi.fn(() => runtimeMocks),
}));

import { useChatMemory } from "../use-chat-memory";
import { CacheService, CACHE_KEYS, CACHE_TTL } from "@/lib/services/cache-service";
import { PkmDomainResourceService } from "@/lib/pkm/pkm-domain-resource";

describe("useChatMemory chat-switching and vault-lock boundaries", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    CacheService.getInstance().clear();
  });

  afterEach(() => {
    cleanup();
    CacheService.getInstance().clear();
  });

  it("withdraws the matching restored occurrence without replaying it", async () => {
    const messages = ["old", "next"].map(id =>
      ({ id, role: "user" as const, restoredFromHistory: true, text: "Yes" }));
    const { result } = renderHook(() => useChatMemory({
      userId: "owner", vaultKey: "key", vaultEpoch: 1, vaultOwnerToken: "token",
      getToken: () => "token", conversationId: "chat", messages,
    }));
    await result.current.withdrawMessages("chat", ["next"], messages);
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("user\n#2\nYes"));
    expect(runtimeMocks.withdrawSources).toHaveBeenCalledWith("chat", [Buffer.from(bytes).toString("hex")]);
    expect(runtimeMocks.registerSnapshot).not.toHaveBeenCalled();
  });

  it("ignores restored historical turns when switching chats while capturing live turns in that reopened chat", async () => {
    const getToken = () => "vault-token";
    const { rerender } = renderHook(
      ({ conversationId, messages }) =>
        useChatMemory({
          userId: "owner-1",
          vaultKey: "vault-key",
          vaultEpoch: 1,
          vaultOwnerToken: "vault-token",
          getToken,
          conversationId,
          messages,
        }),
      {
        initialProps: {
          conversationId: "chat-old",
          messages: [
            { id: "hist-1", role: "user" as const, text: "Old deleted preference from last week", restoredFromHistory: true },
            { id: "hist-2", role: "assistant" as const, text: "Noted last week.", restoredFromHistory: true },
          ],
        },
      },
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(runtimeMocks.registerSnapshot).not.toHaveBeenCalled();

    rerender({
      conversationId: "chat-old",
      messages: [
        { id: "hist-1", role: "user" as const, text: "Old deleted preference from last week", restoredFromHistory: true },
        { id: "hist-2", role: "assistant" as const, text: "Noted last week.", restoredFromHistory: true },
        { id: "live-3", role: "user" as const, text: "New live preference in reopened chat" },
      ],
    });

    await vi.waitFor(() => expect(runtimeMocks.registerSnapshot).toHaveBeenCalledOnce());
    const call = runtimeMocks.registerSnapshot.mock.calls[0]![0] as {
      conversationId: string;
      messages: Array<{ id: string; content: string }>;
    };
    expect(call.conversationId).toBe("chat-old");
    expect(call.messages).toHaveLength(1);
    expect(call.messages[0]!.content).toBe("New live preference in reopened chat");
  });

  it("preserves distinct source ids for repeated short confirmations and does not re-fire remember on token renewal or restored history", async () => {
    let token = "vault-token-1";
    const { rerender } = renderHook(
      ({ vaultOwnerToken, messages }) =>
        useChatMemory({
          userId: "owner-1",
          vaultKey: "vault-key",
          vaultEpoch: 1,
          vaultOwnerToken,
          getToken: () => token,
          conversationId: "chat-live",
          messages,
        }),
      {
        initialProps: {
          vaultOwnerToken: "vault-token-1",
          messages: [
            { id: "h0", role: "user" as const, text: "Remember my old deleted note", restoredFromHistory: true },
            { id: "m1", role: "assistant" as const, text: "Save home address?" },
            { id: "m2", role: "user" as const, text: "Yes" },
            { id: "m3", role: "assistant" as const, text: "Save travel seat preference?" },
            { id: "m4", role: "user" as const, text: "Yes" },
            { id: "m5", role: "user" as const, text: "Remember that I study robotics." },
          ],
        },
      },
    );

    await vi.waitFor(() => expect(runtimeMocks.registerSnapshot).toHaveBeenCalledOnce());
    const call = runtimeMocks.registerSnapshot.mock.calls[0]![0] as {
      messages: Array<{ id: string; role: string; content: string }>;
    };
    const yesTurns = call.messages.filter((message) => message.content === "Yes");
    expect(yesTurns).toHaveLength(2);
    expect(yesTurns[0]!.id).not.toBe(yesTurns[1]!.id);
    await vi.waitFor(() => expect(runtimeMocks.trigger).toHaveBeenCalledTimes(1));

    // Renewing vaultOwnerToken or attaching serverMessageId must not re-fire `trigger("remember")`.
    token = "vault-token-2";
    rerender({
      vaultOwnerToken: "vault-token-2",
      messages: [
        { id: "h0", role: "user" as const, text: "Remember my old deleted note", restoredFromHistory: true },
        { id: "m1", role: "assistant" as const, text: "Save home address?" },
        { id: "m2", role: "user" as const, text: "Yes" },
        { id: "m3", role: "assistant" as const, text: "Save travel seat preference?" },
        { id: "m4", role: "user" as const, text: "Yes" },
        { id: "m5", serverMessageId: "srv-m5", role: "user" as const, text: "Remember that I study robotics." },
      ],
    });
    await vi.waitFor(() => expect(runtimeMocks.registerSnapshot).toHaveBeenCalledTimes(2));
    expect(runtimeMocks.trigger).toHaveBeenCalledTimes(1);
  });

  it("captures the owner's reminder without copying Location review metadata into memory", async () => {
    const messages = [
      {
        id: "location-card",
        role: "assistant" as const,
        text: "Review your Location share.",
        locationChatProposal: { id: "location-review-id", people: ["Synthetic recipient"] },
      },
      {
        id: "remember",
        role: "user" as const,
        text: "Remember that I prefer short live shares.",
      },
    ];
    renderHook(() =>
      useChatMemory({
        userId: "owner-1",
        vaultKey: "vault-key",
        vaultEpoch: 1,
        vaultOwnerToken: "vault-token",
        getToken: () => "vault-token",
        conversationId: "chat-location",
        messages,
      }),
    );

    await vi.waitFor(() => expect(runtimeMocks.registerSnapshot).toHaveBeenCalledOnce());
    const snapshot = runtimeMocks.registerSnapshot.mock.calls[0]![0];
    expect(snapshot).toMatchObject({
      messages: [
        { content: "Remember that I prefer short live shares." },
      ],
    });
    expect(JSON.stringify(snapshot)).not.toMatch(/location-review-id|Synthetic recipient/);
    await vi.waitFor(() => expect(runtimeMocks.trigger).toHaveBeenCalledWith("remember"));
  });

  const memoryOf = async (messages: Array<Record<string, unknown>>) => {
    const hook = renderHook(({ list }) => useChatMemory({
      userId: "owner-1", vaultKey: "vault-key", vaultEpoch: 1, vaultOwnerToken: "vault-token",
      getToken: () => "vault-token", conversationId: "chat-mango", messages: list as never,
    }), { initialProps: { list: messages } });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    const saved = () => runtimeMocks.registerSnapshot.mock.calls
      .flatMap(call => (call as unknown as [{ messages: Array<{ content: string }> }])[0].messages.map(one => one.content));
    return { hook, saved };
  };
  const calendar = [{ toolBadge: "propose_calendar_event" }];

  it("never saves a drafted, changed or dropped meeting for other chats", async () => {
    const { saved } = await memoryOf([
      { id: "1", role: "user", text: "meet giri jhumma ankit at 5" },
      { id: "2", role: "assistant", text: "Project Mango is ready for 5 PM.", streamEvents: calendar },
      { id: "3", role: "user", text: "make it 6" },
      { id: "4", role: "assistant", text: "Project Mango is now at 6 PM.", streamEvents: calendar },
      { id: "5", role: "user", text: "giri ko hata do" },
      { id: "6", role: "assistant", text: "Project Mango is with Jhumma and Ankit." },
      { id: "7", role: "user", text: "how tall is Everest?" },
      { id: "8", role: "assistant", text: "8,849 metres." },
    ]);
    // Nothing about the meeting. An unrelated answer is still remembered.
    expect(saved()).toEqual(["how tall is Everest?", "8,849 metres."]);
    expect(runtimeMocks.trigger).not.toHaveBeenCalled();
  });

  it.each(["giri ko hata do", "remove that one"])(
    "reads \"%s\" in an open draft as a guest to leave out, never as something to forget",
    async text => {
      const { saved } = await memoryOf([
        { id: "1", role: "user", text: "meet giri jhumma ankit at 5" },
        { id: "2", role: "assistant", text: "Ready to review.", streamEvents: calendar },
        { id: "3", role: "user", text },
        { id: "4", role: "assistant", text: "Ready with the others.", streamEvents: calendar },
        { id: "5", role: "user", text: "forget that I like tea" },
        { id: "6", role: "assistant", text: "Okay.", streamEvents: calendar },
      ]);
      // A clear request to forget still goes through, even while a meeting is open.
      expect(saved()).toEqual(["[Unfinished request] forget that I like tea"]);
    },
  );

  it("saves an action only with the receipt of the code that ran it", async () => {
    const { saved } = await memoryOf([
      { id: "1", role: "user", text: "meet giri at 5" },
      { id: "2", role: "assistant", text: "Ready to review.", streamEvents: calendar },
      { id: "3", role: "user", text: "Schedule meeting", kind: "selection" },
      { id: "4", role: "assistant", text: "Meeting scheduled for 5 PM.", actionReceipt: "completed", actionArea: "calendar" },
      { id: "5", role: "user", text: "thanks" },
      { id: "6", role: "assistant", text: "Any time." },
    ]);
    expect(saved()).toEqual(["Schedule meeting", "[Verified receipt] Meeting scheduled for 5 PM.", "thanks", "Any time."]);
  });

  it.each([
    ["my manager is Dana, book 30 min with her", "my manager is Dana"],
    ["My manager is Dana. Can you book 30 min?", "My manager is Dana."],
    ["I'm allergic to peanuts. Email Dana that I will be late", "I'm allergic to peanuts."],
    ["I’m vegan so tell Dana to book somewhere else", "I’m vegan"],
    ["I have a severe peanut allergy. Email Dana hi", "I have a severe peanut allergy."],
    ["My wife, Sarah, is a doctor. Email Dana", "My wife, Sarah, is a doctor."],
    ["remember that I like tea, and email Dana the plan", "remember that I like tea"],
    ["Email Dana that my flight is delayed", null],
    ["Can you book 30 min with my manager?", null],
    ["My meeting with Giri is at 5. Add Ankit", null],
  ])("keeps only the owner's fact from the unfinished request %j", async (text, fact) => {
    const request = { id: "1", role: "user", text };
    const kept = fact ? [`[Unfinished request] ${fact}`] : [];
    const { hook, saved } = await memoryOf([request, { id: "2", role: "assistant", text: "", status: "streaming" }]);
    expect(saved()).toEqual([]);
    hook.rerender({ list: [request, { id: "2", role: "assistant", text: "Ready.", streamEvents: calendar }] });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    expect(saved()).toEqual(kept);
  });

  it.each([
    ["Save this about me", ["[Unfinished request] Save this about me\n\nI build robots."]],
    ["Email Dana this", []],
  ])("keeps a pasted text only when asked to: %j", async (text, kept) => {
    const { saved } = await memoryOf([
      { id: "1", role: "user", text, attachments: [{ text: "I build robots." }] },
      { id: "2", role: "assistant", text: "Ready.", streamEvents: calendar },
    ]);
    expect(saved()).toEqual(kept);
  });

  const email = [{ toolBadge: "open_gmail_email_draft" }];

  it("closes only the draft a receipt is for", async () => {
    const chat = (area: string) => [
      { id: "1", role: "user", text: "meet giri and Menasri at 5" },
      { id: "2", role: "assistant", text: "Giri is ready for 5 PM.", streamEvents: calendar },
      { id: "3", role: "assistant", text: "Connection request sent to Menasri Vale.", actionReceipt: "completed", actionArea: area },
      { id: "4", role: "user", text: "ok" },
      { id: "5", role: "assistant", text: "Giri is in for 5 PM." },
    ];
    const connect = await memoryOf(chat("connection"));
    expect(connect.saved()).toEqual(["[Verified receipt] Connection request sent to Menasri Vale.", "ok"]);
    connect.hook.unmount();
    vi.clearAllMocks();
    const booked = await memoryOf(chat("calendar"));
    expect(booked.saved()).toContain("Giri is in for 5 PM.");
  });

  it("remembers what follows an email sent from its card", async () => {
    const chat = (sent: boolean) => [
      { id: "1", role: "user", text: "email Dana the plan" },
      { id: "2", role: "assistant", text: "Your note to Dana is ready.", streamEvents: email,
        ...(sent ? { actionReceipt: "completed", actionArea: "email" } : {}) },
      { id: "3", role: "user", text: "thanks" },
      { id: "4", role: "assistant", text: "Dana has it now." },
    ];
    const { hook, saved } = await memoryOf(chat(false));
    expect(saved()).toEqual(["thanks"]);
    hook.rerender({ list: chat(true) });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    expect(saved()).toContain("Dana has it now.");
  });

  it("still remembers new replies in a reopened chat with an old proposal", async () => {
    const { saved } = await memoryOf([
      { id: "1", role: "user", text: "meet giri at 5", restoredFromHistory: true },
      { id: "2", role: "assistant", text: "Project Mango is ready for 5 PM.", streamEvents: calendar, restoredFromHistory: true },
      { id: "3", role: "user", text: "what is a good beginner marathon plan?" },
      { id: "4", role: "assistant", text: "Sixteen weeks, three runs a week." },
      { id: "5", role: "user", text: "and the meeting?" },
      { id: "6", role: "assistant", text: "Project Mango is at 5 PM." },
      { id: "7", role: "assistant", text: "It's scheduled for 5 PM." },
    ]);
    expect(saved()).toEqual([
      "what is a good beginner marathon plan?", "Sixteen weeks, three runs a week.", "and the meeting?",
    ]);
  });

  it("keeps waiting for the answer when the token renews, and lets go when the vault locks", async () => {
    const messages = [
      { id: "1", role: "user" as const, text: "I'm vegan. Email Dana that I will be late" },
      { id: "2", role: "assistant" as const, text: "", status: "streaming" as const },
    ];
    const first = { vaultKey: "vault-key" as string | null, vaultEpoch: 1, vaultOwnerToken: "token-1" as string | null };
    const { rerender } = renderHook(props => useChatMemory({
      userId: "owner-1", conversationId: "chat-1", messages, getToken: () => props.vaultOwnerToken, ...props,
    }), { initialProps: first });
    const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    await settle();
    // A silent renewal changes the token, and can advance the epoch with it.
    rerender({ ...first, vaultOwnerToken: "token-2" });
    await settle();
    rerender({ ...first, vaultOwnerToken: "token-3", vaultEpoch: 2 });
    await settle();
    expect(runtimeMocks.registerSnapshot).not.toHaveBeenCalled();
    rerender({ vaultKey: null, vaultEpoch: 3, vaultOwnerToken: null });
    await settle();
    expect(runtimeMocks.registerSnapshot).toHaveBeenCalledOnce();
    // Left before the answer came: the fact stays, the request beside it does not.
    expect(JSON.stringify(runtimeMocks.registerSnapshot.mock.calls)).toContain("I'm vegan.");
    expect(JSON.stringify(runtimeMocks.registerSnapshot.mock.calls)).not.toContain("Dana");
  });

  it("waits for One's answer before saving, and keeps the words if the owner leaves first", async () => {
    const { hook, saved } = await memoryOf([
      { id: "1", role: "user", text: "suggest a plan for a spring marathon" },
      { id: "2", role: "assistant", text: "", status: "streaming" },
    ]);
    expect(saved()).toEqual([]);
    hook.unmount();
    expect(saved()).toEqual(["suggest a plan for a spring marathon"]);
  });

  it.each([
    ["Drop my address from what you know", true],
    ["Can you forget my address?", true],
    ["mera address hata do apni memory se", true],
    ["Drop my address from what you know and email Dana", false],
    ["Drop my address from what you know. Book 30 min with Dana", false],
    ["remove that one", false],
    ["Drop Giri and book it", false],
  ])("starts a clear request to forget before One has answered, and nothing else: %j", async (text, atOnce) => {
    const { saved } = await memoryOf([
      { id: "1", role: "user", text }, { id: "2", role: "assistant", text: "", status: "streaming" },
    ]);
    expect(saved()).toEqual(atOnce ? [text] : []);
    expect(runtimeMocks.trigger).toHaveBeenCalledTimes(atOnce ? 1 : 0);
  });

  it.each(["Always answer with bullet points.", "Change style.md to use short answers.", "Remember my writing style."])(
    "starts the standing instruction %j while the reply is still streaming", async text => {
      const { saved } = await memoryOf([
        { id: "u", role: "user", text },
        { id: "a", role: "assistant", text: "Still writing", status: "streaming" },
      ]);
      expect(saved()).toEqual([text]);
      expect(runtimeMocks.trigger).toHaveBeenCalledWith("remember");
    },
  );

  it("dispatches a settled ordinary fact after streaming without requesting explicit authority", async () => {
    const user = { id: "u", role: "user", text: "Morning flights work better for team offsites." };
    const { hook, saved } = await memoryOf([user, { id: "a", role: "assistant", status: "streaming", text: "" }]);
    expect(saved()).toEqual([]);
    hook.rerender({ list: [user, { id: "a", role: "assistant", text: "Understood." }] });
    await vi.waitFor(() => expect(runtimeMocks.registerSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({ turnComplete: true }),
    ));
    expect(saved()).toEqual([user.text, "Understood."]);
    expect(runtimeMocks.trigger).not.toHaveBeenCalled();
  });

  it("triggers remember immediately for natural wiki and scope save instructions in chat", async () => {
    renderHook(() =>
      useChatMemory({
        userId: "owner-1",
        vaultKey: "vault-key",
        vaultEpoch: 1,
        vaultOwnerToken: "vault-token",
        getToken: () => "vault-token",
        conversationId: "chat-wiki-trigger",
        messages: [
          {
            id: "w1",
            role: "user",
            text: "Can you save this about me in a wiki format and create scopes for travel?",
          },
        ],
      }),
    );

    await vi.waitFor(() => expect(runtimeMocks.registerSnapshot).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(runtimeMocks.trigger).toHaveBeenCalledWith("remember"));
  });

  it("purges non-financial decrypted PKM domain caches when invalidating all domains for a locked user", () => {
    const cache = CacheService.getInstance();
    cache.set(CACHE_KEYS.DOMAIN_DATA("owner-1", "one_memory"), { markdown: "secret" }, CACHE_TTL.SESSION);
    cache.set(CACHE_KEYS.DOMAIN_DATA("owner-1", "identity"), { legal_name: "Owner" }, CACHE_TTL.SESSION);
    cache.set("pkm_domain_resource_owner-1_one_memory_all", { data: { markdown: "secret" } }, CACHE_TTL.SESSION);
    cache.set(CACHE_KEYS.DOMAIN_DATA("owner-2", "one_memory"), { markdown: "other-owner" }, CACHE_TTL.SESSION);

    PkmDomainResourceService.invalidateAllForUser("owner-1", {
      includeDevice: false,
      includeBackingCaches: true,
    });

    expect(cache.get(CACHE_KEYS.DOMAIN_DATA("owner-1", "one_memory"))).toBeNull();
    expect(cache.get(CACHE_KEYS.DOMAIN_DATA("owner-1", "identity"))).toBeNull();
    expect(cache.get("pkm_domain_resource_owner-1_one_memory_all")).toBeNull();
    expect(cache.get(CACHE_KEYS.DOMAIN_DATA("owner-2", "one_memory"))).toEqual({ markdown: "other-owner" });
  });

  it.each([
    "Please delete my favorite color from memory",
    "Remove that I live in Mumbai",
    "Erase my peanut allergy",
    "Clear my preference for window seats",
  ])("triggers remember immediately for explicit delete cue: %s", async (text) => {
    renderHook(() =>
      useChatMemory({
        userId: "owner-1",
        vaultKey: "vault-key",
        vaultEpoch: 1,
        vaultOwnerToken: "vault-token",
        getToken: () => "vault-token",
        conversationId: "chat-delete-cue",
        messages: [{ id: "d1", role: "user", text }],
      }),
    );

    await vi.waitFor(() => expect(runtimeMocks.registerSnapshot).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(runtimeMocks.trigger).toHaveBeenCalledWith("remember"));
  });

  it("does not fire remember on non-memory phrases like clearing a coding doubt", async () => {
    renderHook(() =>
      useChatMemory({
        userId: "owner-1",
        vaultKey: "vault-key",
        vaultEpoch: 1,
        vaultOwnerToken: "vault-token",
        getToken: () => "vault-token",
        conversationId: "chat-non-memory-clear",
        messages: [{ id: "c1", role: "user", text: "Can you clear my doubt about recursion?" }],
      }),
    );

    await vi.waitFor(() => expect(runtimeMocks.registerSnapshot).toHaveBeenCalledOnce());
    await act(async () => {
      await Promise.resolve();
    });
    expect(runtimeMocks.trigger).not.toHaveBeenCalled();
  });

  it("hydrates and flushes pending encrypted turns on cold mount and awaits in-flight explicit commits", async () => {
    let releaseTrigger!: (value: boolean) => void;
    runtimeMocks.trigger.mockImplementationOnce(
      () => new Promise<boolean>((resolve) => { releaseTrigger = resolve; }),
    );
    const { result } = renderHook(() =>
      useChatMemory({
        userId: "owner-1",
        vaultKey: "vault-key",
        vaultEpoch: 1,
        vaultOwnerToken: "vault-token",
        getToken: () => "vault-token",
        conversationId: "chat-cold-mount",
        messages: [{ id: "m1", role: "user", text: "Delete my old address from memory" }],
      }),
    );

    await vi.waitFor(() => expect(runtimeMocks.hydrateAndFlush).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(runtimeMocks.trigger).toHaveBeenCalledWith("remember"));
    let settled = false;
    const waiting = result.current.waitForCommit().then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    releaseTrigger(true);
    await waiting;
    expect(settled).toBe(true);
    expect(runtimeMocks.waitForCommit).toHaveBeenCalledOnce();
  });
});

