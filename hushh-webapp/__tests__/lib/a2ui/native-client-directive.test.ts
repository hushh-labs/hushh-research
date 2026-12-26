// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh

import { describe, expect, it, vi } from "vitest";
import {
  consumeNativeAdkFrames,
  createNativeAdkTurnOutput,
  type NativeClientDirective,
} from "@/lib/a2ui/native-adk-visual-stream";
import { parseNativeClientDirectiveToToolEvent } from "@/lib/services/agent-chat-client";
import { directMessageProposal, nativeActionReview } from "@/lib/agent/action-directive-summary";

describe("Native Pod Chat client_directive stream projection", () => {
  it("keeps a message proposal bound through parsing and review", () => {
    const payload = {
      actionId: "messages.send_direct", recipientPersonRef: "person-1", recipientName: "Alex",
      body: "Hello Alex", clientMessageId: "11111111-1111-4111-8111-111111111111",
    };
    const event = parseNativeClientDirectiveToToolEvent({ id: "dm-send", kind: "action", payload }, "chat-1");
    expect(event?.requiresConfirmation).toBe(true);
    expect(directMessageProposal(event?.slots ?? {})).toEqual({
      personRef: "person-1", name: "Alex", body: "Hello Alex", clientMessageId: payload.clientMessageId,
    });
    expect(nativeActionReview(event!.actionId!, event!.slots)).toEqual({
      summary: "Send a message to Alex?", details: [{ label: "Message", value: "Hello Alex" }],
    });
  });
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
  });

  it("extracts interactive mail draft functionResponse frames and ignores refusals", () => {
    const chunk = [
      'event: start\ndata: {"sessionId":"conv-mail"}\n\n',
      `data: ${JSON.stringify({
        id: "evt-1",
        author: "one",
        partial: false,
        content: {
          parts: [
            {
              functionResponse: {
                id: "call-compose",
                name: "open_gmail_email_draft",
                response: {
                  status: "draft_opened",
                  envelope: { to: "pat@example.com", cc: "", bcc: "" },
                  draft: {
                    instruction: "Email Pat",
                    to: "pat@example.com",
                    cc: "",
                    bcc: "",
                    subject: "Hello",
                    body: "Hi Pat!",
                  },
                },
              },
            },
            {
              functionResponse: {
                id: "call-refused",
                name: "open_gmail_email_draft",
                response: { status: "recipient_choice_needed" },
              },
            },
            {
              functionResponse: {
                id: "call-reply",
                name: "open_gmail_reply_draft",
                response: {
                  status: "draft_opened",
                  source_mail_ref: "rs1.nX4-qL9_c2VhbGVkLXJlcGx5LXNvdXJjZQ",
                  to: "ravi@example.com",
                  subject: "Re: Catchup",
                  body: "Works for me!",
                },
              },
            },
          ],
        },
      })}\n\n`,
      'event: done\ndata: {}\n\n',
    ].join("");

    const result = consumeNativeAdkFrames(createNativeAdkTurnOutput(), chunk);
    expect(result.output.status).toBe("complete");
    expect(result.output.emailDraftEvents).toHaveLength(2);
    expect(result.output.emailDraftEvents?.[0]).toMatchObject({
      callId: "call-compose",
      toolName: "open_gmail_email_draft",
    });
    expect(result.output.emailDraftEvents?.[1]).toMatchObject({
      callId: "call-reply",
      toolName: "open_gmail_reply_draft",
    });
  });
});
