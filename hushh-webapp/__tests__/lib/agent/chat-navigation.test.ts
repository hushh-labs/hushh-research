// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh

import { describe, expect, it, vi } from "vitest";
import { chatNavigation, chatRenameReceipt, openReviewedChat } from "@/lib/agent/chat-navigation";
import { nativeActionReview } from "@/lib/agent/action-directive-summary";
import { parseNativeClientDirectiveToToolEvent } from "@/lib/services/agent-chat-client";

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
