import { calendarSlotProposalError, calendarSlotStarts } from "@/lib/calendar/calendar-slot-handoff";
import { beforeEach, describe, expect, it } from "vitest";
import { act, renderHook } from "@testing-library/react";

import { hasRetainedNewChat, useOneConversationSession, useOneComposerDraft } from "@/lib/agent/one-conversation-session";
import { rememberInAppChat } from "@/lib/agent/in-app-chat-selection";
import { advanceVaultSessionEpoch, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { createPendingTextAttachment } from "@/lib/agent/large-text-attachment";
import { canJoinAgentTurn, editQueuedAgentPrompt } from "@/lib/agent/agent-chat-prompt-queue";

describe("One conversation session entry welcome", () => {
  beforeEach(() => {
    useOneConversationSession.getState().clearSession();
  });

  it("queues and consumes a post-setup marker without persisting personal content", () => {
    useOneConversationSession.getState().queueEntryWelcome("owner-a");

    expect(useOneConversationSession.getState().pendingEntryWelcome).toEqual({
      userId: "owner-a",
      kind: "post_setup",
    });

    useOneConversationSession.getState().consumeEntryWelcome("owner-a");
    expect(useOneConversationSession.getState().pendingEntryWelcome).toBeNull();
  });

  it("does not let one owner consume another owner's marker", () => {
    useOneConversationSession.getState().queueEntryWelcome("owner-a");

    useOneConversationSession.getState().consumeEntryWelcome("owner-b");
    expect(useOneConversationSession.getState().pendingEntryWelcome?.userId).toBe(
      "owner-a",
    );
  });

  it("clears the marker at the session boundary", () => {
    useOneConversationSession.getState().queueEntryWelcome("owner-a");
    useOneConversationSession.getState().clearSession();

    expect(useOneConversationSession.getState().pendingEntryWelcome).toBeNull();
  });

  it("preserves one authoritative draft and editor purpose across a Chat route remount", () => {
    const first = renderHook(() => useOneComposerDraft(true, "owner-a"));
    const context = first.result.current.context;
    const attachment = createPendingTextAttachment("Synthetic attachment", true);
    act(() => {
      first.result.current.setInput("Synthetic 👋\nSecond line");
      first.result.current.setAttachment(attachment);
      first.result.current.setExpanded(true);
    });
    first.unmount();
    const returning = renderHook(() => useOneComposerDraft(true, "owner-a"));
    expect(returning.result.current.ready).toBe(true);
    expect(returning.result.current.context).toBe(context);
    expect(returning.result.current.input).toBe("Synthetic 👋\nSecond line");
    expect(returning.result.current.attachment).toEqual(attachment);
    expect(returning.result.current.expanded).toBe(true);
    returning.unmount();
  });

  it("keeps unsent text and pasted text in the original chat through New and history switches", () => {
    const view = renderHook((id: string | null) => useOneComposerDraft(true, "owner-a", id), {
      initialProps: "a" as string | null,
    });
    const stale = view.result.current.setInput;
    const attachment = createPendingTextAttachment("Only in A");
    act(() => {
      stale("Unsent 👋");
      view.result.current.setAttachment(attachment);
      view.result.current.setExpanded(true);
    });
    act(() => useOneConversationSession.getState().startNewComposerDraft("owner-a"));
    view.rerender(null);
    expect(view.result.current).toMatchObject({ input: "", attachment: null, expanded: false });
    view.rerender("a");
    expect(view.result.current).toMatchObject({ input: "Unsent 👋", attachment, expanded: true });
    act(() => stale("Delayed native edit"));
    expect(view.result.current.input).toBe("Unsent 👋");
    view.rerender("b");
    expect(view.result.current.input).toBe("");
    act(() => view.result.current.setInput("Only in B"));
    view.rerender("a");
    expect(view.result.current.input).toBe("Unsent 👋");
    act(() => {
      view.result.current.setInput("");
      view.result.current.setAttachment(null);
    });
    view.rerender("b");
    expect(view.result.current.input).toBe("Only in B");
    view.rerender("a");
    expect(view.result.current).toMatchObject({ input: "", attachment: null });
    expect(useOneConversationSession.getState().events).toEqual([]);
    view.unmount();
  });

  it("retains the owner's explicit New editor instead of reopening pinned Main", () => {
    const session = useOneConversationSession.getState();
    session.ensureComposerDraft("owner-a", "main");
    session.startNewComposerDraft("owner-a");
    const view = renderHook(() => useOneComposerDraft(true, "owner-a", null));
    act(() => view.result.current.setInput("Only in New"));
    const context = view.result.current.context;
    view.unmount();
    expect(hasRetainedNewChat("owner-b")).toBe(false);
    expect(hasRetainedNewChat("owner-a")).toBe(true);
    const resumed = renderHook(() => useOneComposerDraft(true, "owner-a",
      hasRetainedNewChat("owner-a") ? null : "main"));
    expect(resumed.result.current).toMatchObject({ context, input: "Only in New" });
    resumed.unmount();
    session.startNewComposerDraft("owner-a", true);
    expect(hasRetainedNewChat("owner-a")).toBe(false);
  });

  it("keeps edits and editor identity when delayed history identifies pinned Main", async () => {
    const view = renderHook((id: string | null) => useOneComposerDraft(true, "owner-a", id), {
      initialProps: null as string | null,
    });
    const { context, setInput, setAttachment } = view.result.current;
    const history = Promise.withResolvers<string>();
    const attachment = createPendingTextAttachment("Private pasted text");
    act(() => {
      setInput("Typed before history arrived");
      setAttachment(attachment);
    });
    history.resolve("main");
    const id = await history.promise;
    act(() => useOneConversationSession.getState().bindPinnedMainComposer("owner-a", context!, id, "main"));
    view.rerender(id);
    expect(view.result.current).toMatchObject({ input: "Typed before history arrived", attachment, context });
    view.rerender("other");
    expect(view.result.current).toMatchObject({ input: "", attachment: null });
    view.rerender(id);
    expect(view.result.current.input).toBe("Typed before history arrived");
    view.unmount();
  });

  it("never binds a provisional draft to an unrelated selection, owner, or explicit New", () => {
    const session = useOneConversationSession.getState();
    const view = renderHook(() => useOneComposerDraft(true, "owner-a"));
    const { context, setInput } = view.result.current;
    act(() => setInput("Keep private"));
    act(() => {
      session.bindPinnedMainComposer("owner-b", context!, "main", "main");
      session.bindPinnedMainComposer("owner-a", context!, "other", "main");
      rememberInAppChat("owner-a", "other");
      session.bindPinnedMainComposer("owner-a", context!, "main", "main");
      rememberInAppChat("owner-a", null);
    });
    expect(view.result.current).toMatchObject({ input: "Keep private", context });
    act(() => session.startNewComposerDraft("owner-a"));
    const next = view.result.current;
    act(() => {
      next.setInput("Only New");
      session.bindPinnedMainComposer("owner-a", next.context!, "main", "main");
    });
    expect(view.result.current.input).toBe("Only New");
    expect(hasRetainedNewChat("owner-a")).toBe(true);
    view.unmount();
  });

  it("preserves an existing parked Main draft and never transfers provisional text on selection", () => {
    const session = useOneConversationSession.getState();
    const view = renderHook((id: string | null) => useOneComposerDraft(true, "owner-a", id), {
      initialProps: "main" as string | null,
    });
    act(() => view.result.current.setInput("Saved editor"));
    view.rerender(null);
    const provisional = view.result.current;
    act(() => {
      provisional.setInput("Provisional text");
      session.bindPinnedMainComposer("owner-a", provisional.context!, "main", "main");
    });
    expect(view.result.current.input).toBe("Provisional text");
    view.rerender("other");
    expect(view.result.current.input).toBe("");
    view.rerender("main");
    expect(view.result.current.input).toBe("Saved editor");
    view.unmount();
  });

  it("assigns the accepted first turn while unmounted without losing subsequent edits", () => {
    const session = useOneConversationSession.getState();
    session.ensureComposerDraft("owner-a");
    session.startNewComposerDraft("owner-a");
    const view = renderHook(() => useOneComposerDraft(true, "owner-a"));
    const { context, setInput } = view.result.current;
    act(() => setInput("Edited during admission"));
    view.unmount();
    session.assignComposerConversation("owner-a", context!, "assigned");
    expect(hasRetainedNewChat("owner-a")).toBe(false);
    const returning = renderHook(() => useOneComposerDraft(true, "owner-a", "assigned"));
    expect(returning.result.current).toMatchObject({ context, input: "Edited during admission" });
    returning.unmount();
  });

  it.each(["switch", "vault epoch", "remount", "owner"])(
    "rejects late picker and preview callbacks after %s", async transition => {
      const view = renderHook(({ owner, id }) => useOneComposerDraft(true, owner, id), {
        initialProps: { owner: "owner-a", id: "a" },
      });
      const { isCurrentEditor } = view.result.current;
      const epoch = snapshotVaultSessionEpoch();
      expect(isCurrentEditor(epoch)).toBe(true);
      const pending = Promise.withResolvers<void>();
      const result = pending.promise.then(() => isCurrentEditor(epoch));
      if (transition === "switch") {
        view.rerender({ owner: "owner-a", id: "b" });
        view.rerender({ owner: "owner-a", id: "a" });
      } else if (transition === "owner") {
        view.rerender({ owner: "owner-b", id: "a" });
      } else if (transition === "vault epoch") {
        advanceVaultSessionEpoch();
      } else {
        view.unmount();
      }
      const returned = transition === "remount"
        ? renderHook(() => useOneComposerDraft(true, "owner-a", "a")) : view;
      pending.resolve();
      expect(await result).toBe(false);
      expect(returned.result.current.isCurrentEditor(snapshotVaultSessionEpoch())).toBe(true);
      returned.unmount();
    },
  );

  it("keeps newer edits when a first send assigns a stable ID", () => {
    const view = renderHook((id: string | null) => useOneComposerDraft(true, "owner-a", id), {
      initialProps: null as string | null,
    });
    const { context, setInput } = view.result.current;
    act(() => {
      setInput("Next message");
      useOneConversationSession.getState().assignComposerConversation("owner-a", context!, "created");
    });
    view.rerender("created");
    expect(view.result.current).toMatchObject({ input: "Next message", context });
    view.rerender(null);
    expect(view.result.current.input).toBe("");
    act(() => {
      setInput("Stale edit");
      useOneConversationSession.getState().assignComposerConversation("owner-a", context!, "stale");
    });
    expect(useOneConversationSession.getState().composerDraft?.conversationId).toBeNull();
    expect(view.result.current.input).toBe("");
    view.unmount();
  });

  it("retires parked Calendar data across vault changes even while unmounted", () => {
    const view = renderHook((chat: string) => useOneComposerDraft(true, "owner", chat), { initialProps: "a" });
    const select = view.result.current.setPendingSlot;
    act(() => {
      view.result.current.setInput("Unsent attendee");
      select(slot);
    });
    view.rerender("b");
    act(() => select(null));
    expect(view.result.current.pendingSlot).toBeFalsy();
    view.unmount();
    expect(useOneConversationSession.getState().parkedDrafts[0].pendingSlot).toMatchObject({ selection: slot });
    advanceVaultSessionEpoch();
    expect(useOneConversationSession.getState().parkedDrafts[0].pendingSlot).toBe("expired");
    const restored = renderHook(() => useOneComposerDraft(true, "owner", "a"));
    expect(restored.result.current).toMatchObject({ input: "Unsent attendee", pendingSlot: "expired" });
    act(() => restored.result.current.setPendingSlot(null));
    expect(restored.result.current.pendingSlot).toBeNull();
    restored.unmount();
  });

  it.each(["delete", "lock", "replace", "clear"])("drops parked drafts on %s", reason => {
    const view = renderHook(({ owner, id }) => useOneComposerDraft(true, owner, id), {
      initialProps: { owner: "owner-a" as string | null, id: "a" },
    });
    act(() => {
      view.result.current.setInput("Private");
      view.result.current.setPendingSlot({ ...slot, ownerId: "owner-a" });
    });
    view.rerender({ owner: "owner-a", id: "b" });
    expect(view.result.current.pendingSlot).toBeFalsy();
    if (reason === "delete") {
      act(() => useOneConversationSession.getState().forgetComposerDraft("owner-a", "a"));
    } else if (reason === "clear") {
      act(() => useOneConversationSession.getState().clearSession());
    } else {
      view.rerender({ owner: reason === "lock" ? null : "owner-b", id: "a" });
      expect(view.result.current.input).toBe("");
    }
    view.rerender({ owner: "owner-a", id: "a" });
    expect(view.result.current.input).toBe("");
    expect(view.result.current.pendingSlot).toBeFalsy();
    view.unmount();
  });

  it("erases an active deleted chat without letting stale commands change another owner's draft", () => {
    const session = useOneConversationSession.getState();
    const view = renderHook(() => useOneComposerDraft(true, "owner-a", "saved"));
    const oldEdit = view.result.current.setInput;
    act(() => oldEdit("Pending deletion"));
    act(() => {
      session.forgetComposerDraft("owner-b", "saved");
      session.startNewComposerDraft("owner-b");
    });
    expect(view.result.current.input).toBe("Pending deletion");
    act(() => session.forgetComposerDraft("owner-a", "saved"));
    act(() => oldEdit("Late native callback"));
    expect(view.result.current.input).toBe("");
    expect(useOneConversationSession.getState().parkedDrafts).toEqual([]);
    view.unmount();
  });

  it("rotates blank New editors and evicts old or oversized parked drafts", () => {
    const session = useOneConversationSession.getState();
    session.ensureComposerDraft("owner-a");
    const context = useOneConversationSession.getState().composerDraft!.context;
    session.startNewComposerDraft("owner-a");
    expect(useOneConversationSession.getState().composerDraft!.context).not.toBe(context);
    for (let index = 0; index <= 13; index++) {
      session.ensureComposerDraft("owner-a", String(index));
      const active = useOneConversationSession.getState().composerDraft!;
      session.updateComposerDraft("owner-a", active.context, draft => ({
        ...draft, input: index === 13 ? "x".repeat(1_000_000) : String(index),
        pendingSlot: { selection: { ...slot, ownerId: "owner-a" }, epoch: snapshotVaultSessionEpoch() },
      }));
    }
    session.startNewComposerDraft("owner-a");
    const saved = useOneConversationSession.getState().parkedDrafts;
    expect(saved).toHaveLength(12);
    expect(saved.map(draft => draft.input)).toEqual(Array.from({ length: 12 }, (_, index) => String(12 - index)));
    session.clearComposerDraft();
    expect(useOneConversationSession.getState().parkedDrafts).toEqual([]);
  });

  it("erases a departed owner and refuses stale callbacks after withdrawal or session clear", () => {
    const view = renderHook(({ owner }) => useOneComposerDraft(true, owner), { initialProps: { owner: "owner-a" as string | null } });
    const stale = view.result.current.setInput;
    act(() => stale("Synthetic old draft"));
    view.rerender({ owner: null });
    expect(useOneConversationSession.getState().composerDraft).toBeNull();
    expect(view.result.current.input).toBe("");
    view.rerender({ owner: "owner-b" });
    act(() => { stale("Late response"); view.result.current.setInput("Synthetic new draft"); });
    expect(view.result.current.input).toBe("Synthetic new draft");
    const replaced = view.result.current.setInput;
    act(() => useOneConversationSession.getState().clearSession());
    act(() => replaced("Late response"));
    expect(useOneConversationSession.getState().composerDraft).toBeNull();
    view.unmount();
  });

  it("allows intro editing without admitting or retaining a protected owner draft", () => {
    const view = renderHook(({ owner }) => useOneComposerDraft(true, owner), {
      initialProps: { owner: null as string | null },
    });
    const introEdit = view.result.current.setInput;
    act(() => introEdit("Synthetic introduction"));
    expect(view.result.current.input).toBe("Synthetic introduction");
    expect(view.result.current.ready).toBe(false);
    expect(useOneConversationSession.getState().composerDraft).toBeNull();
    view.rerender({ owner: "owner-a" });
    act(() => introEdit("Delayed intro callback"));
    expect(view.result.current.ready).toBe(true);
    expect(view.result.current.input).toBe("");
    view.rerender({ owner: null });
    expect(view.result.current.input).toBe("");
    expect(useOneConversationSession.getState().composerDraft).toBeNull();
    view.unmount();
  });
});

it("does not join a Calendar zone handoff or retain its zone after an edit", () => {
  const prompt = { id: "calendar-day", text: "Find another time", createdAtMs: 1, joinable: true, timeZoneOverride: "America/New_York" };
  expect(canJoinAgentTurn(prompt)).toBe(false);
  const edited = editQueuedAgentPrompt([prompt], prompt.id, "Different request")[0]!;
  expect(edited.timeZoneOverride).toBeUndefined();
});

import { earliestCalendarSlot, calendarSlotInstruction, type CalendarSlotHandoff } from "@/lib/calendar/calendar-slot-handoff";
const slot: CalendarSlotHandoff = { ownerId: "owner", accountEmail: "owner@example.com", date: "2026-11-01", windowStart: "2026-11-01T05:30:00Z", windowEnd: "2026-11-01T07:30:00Z", durationMinutes: 15, timeZone: "America/New_York" };
it.each([15, 30, 60] as const)("preserves %s minutes and starts at the earliest still-fitting instant", durationMinutes => {
  const selection = { ...slot, durationMinutes };
  const now = Date.parse("2026-11-01T05:45:01Z");
  const start = Date.parse("2026-11-01T05:46:00Z");
  expect(earliestCalendarSlot(selection, now)).toEqual({ startAt: new Date(start).toISOString(), endAt: new Date(start + durationMinutes * 60000).toISOString() });
  expect(calendarSlotInstruction(selection, now)).toContain('"timeZone":"America/New_York"');
  const sessionId = useOneConversationSession.getState().sessionId;
  const handoff = useOneConversationSession.getState().createHandoff({ reason: "user_requested", calendarSlot: selection });
  expect(handoff.calendarSlot).toEqual(selection);
  expect(useOneConversationSession.getState().sessionId).toBe(sessionId);
  useOneConversationSession.getState().consumeHandoff(handoff.id);
  expect(useOneConversationSession.getState().pendingHandoff).toBeNull();
});
it("rejects expired and too-short windows instead of manufacturing a slot", () => {
  expect(earliestCalendarSlot(slot, Date.parse(slot.windowEnd))).toBeNull();
  expect(earliestCalendarSlot({ ...slot, windowEnd: "2026-11-01T05:40:00Z" }, 0)).toBeNull();
});


describe("Calendar slot proposal constraints", () => {
  const slot = { ownerId: "owner", accountEmail: "owner@example.com", date: "2030-01-17", windowStart: "2030-01-17T10:00:00Z", windowEnd: "2030-01-17T12:00:00Z", durationMinutes: 30 as const, timeZone: "Europe/London" };
  const proposal = { accountId: "default", action: "create", title: "Meeting", attendees: ["guest@example.com"], startAt: slot.windowStart, endAt: "2030-01-17T10:30:00Z", conflicts: [] };
  it.each([
    { startAt: "2030-01-17T09:45:00Z", endAt: "2030-01-17T10:15:00Z" },
    { startAt: "2030-01-17T11:45:00Z", endAt: "2030-01-17T12:15:00Z" },
    { endAt: "2030-01-17T11:00:00Z" }, { startAt: null }, { endAt: "invalid" },
    { accountId: "account-b" }, { accountId: undefined },
    { action: "cancel" }, { attendees: "not-an-array" }, { conflicts: [{ title: "Busy" }] },
    { expiresAt: "2030-01-17T08:00:00Z" },
  ])("rejects an invalid or unavailable proposal: %j", changes => {
    expect(calendarSlotProposalError(slot, { ...proposal, ...changes }, Date.parse("2030-01-17T09:00:00Z"))).not.toBeNull();
  });
  it("allows solo focus blocks without attendees while rejecting non-string attendee entries", () => {
    expect(calendarSlotProposalError(slot, { ...proposal, attendees: [] }, Date.parse("2030-01-17T09:00:00Z"))).toBeNull();
    expect(calendarSlotProposalError(slot, { ...proposal, attendees: [123] }, Date.parse("2030-01-17T09:00:00Z"))).not.toBeNull();
  });
  it("accepts only fitting duration and rejects time elapsed before confirmation", () => {
    expect(calendarSlotProposalError(slot, proposal, Date.parse("2030-01-17T09:00:00Z"))).toBeNull();
    expect(calendarSlotProposalError(slot, proposal, Date.parse("2030-01-17T10:01:00Z"))).not.toBeNull();
    expect(calendarSlotStarts(slot, Date.parse("2030-01-17T09:00:00Z"))).toHaveLength(7);
    expect(calendarSlotStarts(slot, Date.parse("2030-01-17T11:45:00Z"))).toEqual([]);
  });
});
