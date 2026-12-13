// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh

import { describe, expect, it, vi } from "vitest";
import {
  consumeNativeAdkFrames,
  createNativeAdkTurnOutput,
  type NativeClientDirective,
} from "@/lib/a2ui/native-adk-visual-stream";
import { parseNativeClientDirectiveToToolEvent } from "@/lib/services/agent-chat-client";

describe("Native Pod Chat client_directive stream projection", () => {
  it("parses valid client_directive SSE frames and ignores malformed payloads", () => {
    const received: Array<{ directive: NativeClientDirective; sessionId?: string }> = [];
    const onDirective = vi.fn((directive: NativeClientDirective, sessionId?: string) => {
      received.push({ directive, sessionId });
    });

    const chunk = [
      'event: start\ndata: {"sessionId":"conv-123"}\n\n',
      'event: client_directive\ndata: {"id":"dir-pref-1","kind":"action","payload":{"actionId":"preferences.set_theme","theme":"dark"}}\n\n',
      'event: client_directive\ndata: {"id":"dir-bad","kind":"unknown_kind","payload":{"actionId":"preferences.set_theme"}}\n\n',
      'event: client_directive\ndata: {"id":"dir-empty","kind":"action","payload":{}}\n\n',
      'event: client_directive\ndata: {"id":"dir-core-1","kind":"confirm_action","payload":{"actionId":"core_files.apply_edit","fileName":"style.md","contentOrPatch":"# Style\\n- Be direct"}}\n\n',
      'event: done\ndata: {}\n\n',
    ].join("");

    const result = consumeNativeAdkFrames(
      createNativeAdkTurnOutput(),
      chunk,
      "",
      undefined,
      false,
      onDirective,
    );

    expect(result.output.status).toBe("complete");
    expect(received).toHaveLength(2);
    expect(received[0]).toEqual({
      sessionId: "conv-123",
      directive: {
        id: "dir-pref-1",
        kind: "action",
        payload: { actionId: "preferences.set_theme", theme: "dark" },
      },
    });
    expect(received[1]).toEqual({
      sessionId: "conv-123",
      directive: {
        id: "dir-core-1",
        kind: "confirm_action",
        payload: {
          actionId: "core_files.apply_edit",
          fileName: "style.md",
          contentOrPatch: "# Style\n- Be direct",
        },
      },
    });
  });

  it("maps reversible actions to direct execution and destructive/core edits to confirmation", () => {
    const prefEvent = parseNativeClientDirectiveToToolEvent(
      {
        id: "dir-1",
        kind: "action",
        payload: { actionId: "preferences.set_theme", theme: "dark" },
      },
      "conv-123",
    );
    expect(prefEvent).not.toBeNull();
    expect(prefEvent?.actionId).toBe("preferences.set_theme");
    expect(prefEvent?.requiresConfirmation).toBe(false);
    expect(prefEvent?.raw.parked).toBe(true);
    expect(prefEvent?.raw.protocol).toBe("native-adk-v1");

    const clearEvent = parseNativeClientDirectiveToToolEvent(
      {
        id: "dir-2",
        kind: "action",
        payload: { actionId: "chat.clear_main" },
      },
      "conv-123",
    );
    expect(clearEvent?.actionId).toBe("chat.clear_main");
    expect(clearEvent?.requiresConfirmation).toBe(true);

    const coreFileEvent = parseNativeClientDirectiveToToolEvent(
      {
        id: "dir-3",
        kind: "action",
        payload: {
          actionId: "core_files.apply_edit",
          fileName: "soul.md",
          contentOrPatch: "# Soul\nBe concise.",
        },
      },
      "conv-123",
    );
    expect(coreFileEvent?.actionId).toBe("core_files.apply_edit");
    expect(coreFileEvent?.requiresConfirmation).toBe(true);

    const feedDismissEvent = parseNativeClientDirectiveToToolEvent(
      {
        id: "dir-4",
        kind: "action",
        payload: { actionId: "feed.dismiss_item", itemId: "42" },
      },
      "conv-123",
    );
    expect(feedDismissEvent?.actionId).toBe("feed.dismiss_item");
    expect(feedDismissEvent?.requiresConfirmation).toBe(true);

    const directMsgEvent = parseNativeClientDirectiveToToolEvent(
      {
        id: "dir-5",
        kind: "action",
        payload: {
          actionId: "messages.send_direct",
          type: "messages.send_confirm",
          proposalId: "dm_send_abc123",
          recipientName: "Ankit",
          recipientPersonRef: "person:ankit",
          body: "Hello Ankit!",
          needsConfirmation: true,
          confirmLabel: "Send message",
        },
      },
      "conv-123",
    );
    expect(directMsgEvent?.actionId).toBe("messages.send_direct");
    expect(directMsgEvent?.label).toBe("Send message");
    expect(directMsgEvent?.requiresConfirmation).toBe(true);

    const directMsgConfirmAlias = parseNativeClientDirectiveToToolEvent(
      {
        id: "dir-6",
        kind: "action",
        payload: {
          type: "messages.send_confirm",
          proposalId: "dm_send_def456",
          recipientName: "Ankit",
          recipientPersonRef: "person:ankit",
          body: "Hello Ankit!",
        },
      },
      "conv-123",
    );
    expect(directMsgConfirmAlias?.actionId).toBe("messages.send_confirm");
    expect(directMsgConfirmAlias?.label).toBe("Send direct message");
    expect(directMsgConfirmAlias?.requiresConfirmation).toBe(true);

    const circleConfirmAlias = parseNativeClientDirectiveToToolEvent(
      {
        id: "dir-7",
        kind: "action",
        payload: {
          type: "circle_chat.send_confirm",
          circleId: "circle-1",
          circleName: "Founders",
          body: "Ready for launch.",
          confirmLabel: "Send to Founders",
        },
      },
      "conv-123",
    );
    expect(circleConfirmAlias?.actionId).toBe("circle_chat.send_confirm");
    expect(circleConfirmAlias?.label).toBe("Send to Founders");
    expect(circleConfirmAlias?.requiresConfirmation).toBe(true);
  });
});
