// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ownerPodRequest = vi.hoisted(() => vi.fn());
vi.mock("@/lib/services/api-service", () => ({ ApiService: { ownerPodRequest } }));

import { admitsNativeCloudChat } from "@/lib/services/native-cloud-chat";
import { forgetAgentAnswers, markAgentAnswered } from "@/lib/services/pod-chat-turn-transport";

const capabilities = () => new Response(JSON.stringify({ nativeAdkChatVersion: 1 }), {
  status: 200, headers: { "content-type": "application/json" },
});
const headers = { Authorization: "Bearer session-a" };

/** A reply that arrives after the 3 s wake hint has fired. */
function slowCapabilities(ms = 4_000) {
  ownerPodRequest.mockImplementation(() => new Promise<Response>((resolve) => {
    setTimeout(() => resolve(capabilities()), ms);
  }));
}

async function admit(onWaking: () => void, auth = headers) {
  const pending = admitsNativeCloudChat(auth, () => true, undefined, false, false, undefined, onWaking);
  await vi.advanceTimersByTimeAsync(5_000);
  return pending;
}

describe("native chat admission", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    ownerPodRequest.mockReset();
    forgetAgentAnswers();
  });
  afterEach(() => vi.useRealTimers());

  it("does not call a slow reply from an agent that just answered a start", async () => {
    markAgentAnswered("https://agent.example/one");
    slowCapabilities();
    const onWaking = vi.fn();
    await expect(admit(onWaking)).resolves.toBe(true);
    expect(onWaking).not.toHaveBeenCalled();
  });

  it("says whether the agent can run on the one memory.md, take pending email drafts, read saved receipts and how long a message may be", async () => {
    const seen = vi.fn();
    ownerPodRequest.mockResolvedValueOnce(capabilities());
    await admitsNativeCloudChat(headers, () => true, undefined, false, false, undefined, undefined, seen);
    ownerPodRequest.mockResolvedValueOnce(new Response(JSON.stringify({
      nativeAdkChatVersion: 1,
      singleMemoryVersion: 1,
      pendingEmailDraftVersion: 1,
      severalEmailDraftsVersion: 1,
      nativeAccountReadVersion: 1,
      chatMessageMaxChars: 64_000,
    })));
    await admitsNativeCloudChat(headers, () => true, undefined, false, false, undefined, undefined, seen);
    ownerPodRequest.mockResolvedValueOnce(new Response(JSON.stringify({ nativeAdkChatVersion: 1, nativeReceiptReadVersion: 1, chatMessageMaxChars: 10 })));
    await admitsNativeCloudChat(headers, () => true, undefined, false, false, undefined, undefined, seen);
    expect(seen.mock.calls).toEqual([
      [{ singleMemory: false, pendingEmailDraft: false, severalEmailDrafts: false, receiptReads: false, accountReads: false, mailChoices: false, mailThreads: false, moreMailFollowups: false, memoryBoundary: false, messageMaxChars: 8_000 }],
      [{ singleMemory: true, pendingEmailDraft: true, severalEmailDrafts: true, receiptReads: false, accountReads: true, mailChoices: false, mailThreads: false, moreMailFollowups: false, memoryBoundary: false, messageMaxChars: 64_000 }],
      // A limit below what every agent accepts is not believed.
      [{ singleMemory: false, pendingEmailDraft: false, severalEmailDrafts: false, receiptReads: true, accountReads: false, mailChoices: false, mailThreads: false, moreMailFollowups: false, memoryBoundary: false, messageMaxChars: 8_000 }],
    ]);
  });

  it("still reports a start when no agent has answered recently", async () => {
    slowCapabilities();
    const onWaking = vi.fn();
    await expect(admit(onWaking)).resolves.toBe(true);
    expect(onWaking).toHaveBeenCalledTimes(1);
  });
});
