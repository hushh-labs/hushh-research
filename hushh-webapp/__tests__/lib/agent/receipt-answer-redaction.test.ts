import { describe, expect, it } from "vitest";
import {
  RECEIPT_ANSWER_UNFINISHED_TEXT,
  TURN_DETACHED_STOPPED_TEXT,
  TURN_STOPPED_TEXT,
  retireReceiptAnswer,
} from "@/lib/agent/receipt-answer-redaction";
import { settleStaleStreamingMessages } from "@/components/agent/workspace/agent-message-transforms";
import type { AgentMessage } from "@/components/agent/workspace/types";

describe("retiring a receipt answer", () => {
  it("settles a turn still running, so it never streams forever with its outcome hidden", () => {
    // A redacted message takes no later updates; a vault or owner change mid-turn
    // used to leave it streaming with its timer running and no error or retry.
    const running = { text: "Partial", status: "streaming" as const, receiptPrivate: { ownerId: "owner" } };
    expect(retireReceiptAnswer(running)).toMatchObject({
      status: "done", text: RECEIPT_ANSWER_UNFINISHED_TEXT, receiptPrivate: undefined, receiptRedacted: true,
    });
    const failed = { text: "Partial", status: "error" as const, errorNotice: "Receipt authority changed. Ask again." };
    expect(retireReceiptAnswer(failed)).toMatchObject({ status: "error", text: "Receipt authority changed. Ask again." });
  });
});


it("retires account facts with an account receipt", () => {
  expect(retireReceiptAnswer({ text: "Private name", status: "done" as const, receiptPrivate: { ownerId: "owner", kind: "account" as const } })).toMatchObject({ text: "A private account answer was shown for that turn. Ask again to read your account.", receiptPrivate: undefined });
});

it("preserves finished owner-encrypted portfolio answers across reload and chat retirement while still settling interrupted turns", () => {
  const finished = retireReceiptAnswer({
    text: "TSLA is up 179.2% live; your largest loser is XYZ (-$420).",
    status: "done" as const,
    structuredExperiences: [{ id: "card-1", experience: { type: "finance_portfolio" } }],
    streamEvents: [{ id: "ev-1" }],
    receiptPrivate: { ownerId: "owner", kind: "portfolio" as const },
  });
  expect(finished.text).toBe("TSLA is up 179.2% live; your largest loser is XYZ (-$420).");
  expect(finished.receiptRedacted).toBe(false);
  expect(finished.structuredExperiences).toHaveLength(1);
  expect(finished.streamEvents).toEqual([]);
  expect(finished.receiptPrivate).toBeUndefined();

  const interrupted = retireReceiptAnswer({
    text: "Partial",
    status: "streaming" as const,
    receiptPrivate: { ownerId: "owner", kind: "portfolio" as const },
  });
  expect(interrupted.status).toBe("done");
  expect(interrupted.receiptRedacted).toBe(true);
  expect(interrupted.text).toBe("The portfolio read ended before it finished. Ask again.");
});

describe("detached turn settlement and calm stopped copy", () => {
  it("uses plain human stop copy instead of raw cancellation jargon", () => {
    expect(TURN_STOPPED_TEXT).toBe("Stopped.");
    expect(TURN_DETACHED_STOPPED_TEXT).toContain("Try again");
    expect(TURN_STOPPED_TEXT).not.toMatch(/agent turn canceled/i);
  });

  it("settles orphaned streaming assistant turns while preserving structured brief cards and drops empty reattach placeholders", () => {
    const messages = [
      {
        id: "msg-1-assistant",
        role: "assistant",
        text: "",
        timestamp: "11:37 PM",
        status: "streaming",
        isThinkingStreaming: true,
        structuredExperiences: [{ kind: "mail_brief", threads: [] }],
        streamEvents: [{ id: "ev-1", label: "Gmail", status: "running", createdAtMs: 1 }],
      },
      {
        id: "reattach-conv-1",
        role: "assistant",
        text: "",
        timestamp: "11:38 PM",
        status: "streaming",
      },
    ] as unknown as AgentMessage[];

    const settled = settleStaleStreamingMessages(messages);
    expect(settled).toHaveLength(1);
    expect(settled[0]?.id).toBe("msg-1-assistant");
    expect(settled[0]?.status).toBe("done");
    expect(settled[0]?.isThinkingStreaming).toBe(false);
    expect(settled[0]?.structuredExperiences).toHaveLength(1);
    expect(settled[0]?.streamEvents?.[0]?.status).toBe("done");
  });
});
