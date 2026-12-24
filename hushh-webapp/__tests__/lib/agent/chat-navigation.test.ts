// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh

import { describe, expect, it, vi } from "vitest";
import { chatChangeReady, chatNavigation, chatRenameReceipt, openReviewedChat, runsAfterReply } from "@/lib/agent/chat-navigation";
import { nativeActionReview } from "@/lib/agent/action-directive-summary";
import { parseNativeClientDirectiveToToolEvent, parseStateActionDirective } from "@/lib/services/agent-chat-client";

const target = { type: "chat.switch", conversationId: "conv_123", title: "Taxes" };
const draft = { type: "chat.new", title: "Roadmap" };
const ports = () => ({
  ready: () => true,
  current: (): string | null => "old",
  newDraft: vi.fn(),
  select: vi.fn(async (_id: string) => {}),
});

describe("reviewed chat navigation", () => {
  it.each([["chat.switch_conversation", target], ["chat.start_new", draft]] as const)(
    "requires a named review for %s", (actionId, slots) => {
      const event = parseNativeClientDirectiveToToolEvent(
        { id: "d1", kind: "action", payload: { actionId, ...slots } }, "old",
      );
      expect(event?.requiresConfirmation).toBe(true);
      const review = nativeActionReview(actionId, event!.slots);
      expect(review?.details[0]?.value).toBe(slots.title);
      expect(JSON.stringify(review)).not.toContain("conv_123");
    },
  );

  it("treats a rename as a readback receipt only", () => {
    const payload = { ...target, actionId: "chat.rename_conversation", type: "chat.renamed" };
    const event = parseNativeClientDirectiveToToolEvent({ id: "r", kind: "action", payload }, "old");
    expect(chatRenameReceipt(event!.slots)).toEqual({ id: "conv_123", title: "Taxes" });
    expect(chatRenameReceipt(target)).toBeNull();
    const revision = crypto.randomUUID();
    const receipt = {...payload, titleRevision:revision, undoable:true};
    expect(chatRenameReceipt(receipt)).toEqual({id:"conv_123",title:"Taxes",revision});
    expect(chatRenameReceipt({...receipt,titleRevision:"Taxes"})).not.toHaveProperty("revision");
    expect(chatRenameReceipt({...receipt,undoable:false})).not.toHaveProperty("revision");
    expect(nativeActionReview(payload.actionId, payload)).toBeNull();
  });

  it.each([undefined, "", "..", ["id"], "id/other", "a".repeat(257)])(
    "rejects malformed targets even with a main flag", (conversationId) => {
      expect(nativeActionReview("chat.switch_conversation", { ...target, conversationId, isMainChat: true })).toBeNull();
    },
  );

  it("does not navigate on a stale review or replace a draft", async () => {
    const controls = { ...ports(), ready: () => false };
    for (const request of [chatNavigation("chat.start_new", draft), chatNavigation("chat.switch_conversation", target)]) {
      expect((await openReviewedChat(request, controls)).status).toBe("blocked");
    }
    expect(controls.newDraft).not.toHaveBeenCalled();
    expect(controls.select).not.toHaveBeenCalled();
  });

  it("passes the requested draft title and verifies the draft opened", async () => {
    const controls = ports();
    controls.newDraft.mockImplementation(() => { controls.current = () => null; });
    expect((await openReviewedChat(chatNavigation("chat.start_new", draft), controls)).status).toBe("succeeded");
    expect(controls.newDraft).toHaveBeenCalledWith("Roadmap");
  });

  it("waits for restore and refuses success on failed or superseded selection", async () => {
    const controls = ports();
    const request = chatNavigation("chat.switch_conversation", { ...target, isMainChat: true });
    expect((await openReviewedChat(request, controls)).status).toBe("failed");
    controls.select.mockImplementation(async id => {
      await Promise.resolve();
      controls.current = () => id;
    });
    expect((await openReviewedChat(request, controls)).status).toBe("succeeded");
    expect(controls.select).toHaveBeenCalledWith("conv_123");
  });
});

describe("owner-requested chat changes", () => {
  const restricted = [
    "chat.clear_main", "chat.delete_conversation", "chat.clear_conversation",
    "messages.send_direct", "circle_chat.send", "advisor_reviews.create", "earnings.update_request_pricing",
    "connect.send_request", "connect.accept_request", "location.approve_request", "location.create_public_link",
  ];
  // Reversible or access-reducing, so asking for one is enough. The server still has to clear it.
  const automatic = ["core_files.apply_edit", "finance.commit_portfolio_artifact", "tasks.remove", "feed.dismiss_item"];
  const parsers = [
    ["native", (payload: Record<string, unknown>) =>
      parseNativeClientDirectiveToToolEvent({ id: "d1", kind: "action", payload }, "old")],
    ["state", (payload: Record<string, unknown>) =>
      parseStateActionDirective("/hussh:pending_directive:chat", { kind: "action", payload }, "old")],
  ] as const;

  it.each(parsers)("%s: runs a switch or new chat without a card only when the server cleared it", (_name, parse) => {
    for (const [actionId, slots] of [["chat.switch_conversation", target], ["chat.start_new", draft]] as const) {
      expect(parse({ actionId, ...slots, needsConfirmation: false })?.requiresConfirmation).toBe(false);
      // Older servers and tainted turns keep the card.
      expect(parse({ actionId, ...slots })?.requiresConfirmation).toBe(true);
      expect(parse({ actionId, ...slots, needsConfirmation: true })?.requiresConfirmation).toBe(true);
      expect(parse({ actionId, ...slots, needsConfirmation: "false" })?.requiresConfirmation).toBe(true);
    }
  });

  it.each(parsers)("%s: never lets the server clear a card for restricted actions", (_name, parse) => {
    for (const actionId of restricted) {
      const event = parse({ actionId, needsConfirmation: false, slots: { value: "x" } });
      expect(event?.requiresConfirmation, actionId).toBe(true);
    }
    for (const actionId of automatic) {
      expect(parse({ actionId, needsConfirmation: false, slots: { value: "x" } })?.requiresConfirmation, actionId).toBe(false);
      expect(parse({ actionId, slots: { value: "x" } })?.requiresConfirmation, actionId).toBe(true);
    }
  });

  it("runs only parked, uncarded navigation or chat changes after the reply", () => {
    const base = { actionId: "chat.start_new", requiresConfirmation: false, trustedActivationRequired: false, raw: { parked: true } };
    expect(runsAfterReply(base, false)).toBe(true);
    expect(runsAfterReply({ ...base, actionId: "chat.switch_conversation" }, false)).toBe(true);
    expect(runsAfterReply({ ...base, actionId: "route.profile" }, true)).toBe(true);
    expect(runsAfterReply({ ...base, requiresConfirmation: true }, false)).toBe(false);
    expect(runsAfterReply({ ...base, trustedActivationRequired: true }, true)).toBe(false);
    expect(runsAfterReply({ ...base, raw: { parked: false } }, true)).toBe(false);
    // Inline actions keep running at once; they never leave the chat.
    expect(runsAfterReply({ ...base, actionId: "pkm.add" }, false)).toBe(false);
    expect(runsAfterReply({ ...base, actionId: "chat.delete_conversation" }, false)).toBe(false);
  });

  it("keeps a saved chat's draft by parking it, and never drops an unsaved draft or queued messages", () => {
    const state = { busy: false, conversationId: "old", hasDraft: true, queued: 0 };
    expect(chatChangeReady(state)).toBe(true);
    expect(chatChangeReady({ ...state, conversationId: null })).toBe(false);
    expect(chatChangeReady({ ...state, conversationId: null, hasDraft: false })).toBe(true);
    expect(chatChangeReady({ ...state, queued: 1 })).toBe(false);
    expect(chatChangeReady({ ...state, busy: true })).toBe(false);
  });
});
