import { describe, expect, it } from "vitest";

import { consumeNativeAdkFrames, createNativeAdkTurnOutput } from "@/lib/a2ui/native-adk-visual-stream";
import { formatAgentChatErrorMessage } from "@/lib/services/agent-chat-client";

const GENERIC = formatAgentChatErrorMessage("", "AGENT_ERROR");

function failedTurn(code: unknown) {
  const frame = `event: error\ndata: ${JSON.stringify({ code, message: "PRIVATE_DETAIL" })}\n\n`;
  return consumeNativeAdkFrames(createNativeAdkTurnOutput(), frame, "").output;
}

describe("private agent chat failures", () => {
  it.each([
    ["RESOURCE_EXHAUSTED", /at capacity/],
    ["MODEL_UNAVAILABLE", /briefly unavailable/],
    ["TEXT_AUTHORITY_ENDED", /access changed/],
    ["TEXT_CONTENT_FILTERED", /filtered/],
    ["AGENT_RUNTIME_EMPTY_RESPONSE", /did not receive a response/],
    ["AGENT_RUNTIME_UNFINISHED_WORK", /Check whether it went through/],
    ["OWNER_AI_KEY_REFUSED", /did not accept your key/],
    ["OWNER_AI_QUOTA_EXCEEDED", /out of quota/],
    ["CHAT_KEY_REQUIRED", /Unlock your vault/],
  ])("explains %s in its own words", (code, copy) => {
    const turn = failedTurn(code);
    expect(turn).toMatchObject({ status: "error", errorCode: code });
    const message = formatAgentChatErrorMessage("", turn.errorCode);
    expect(message).toMatch(copy);
    expect(message).not.toBe(GENERIC);
    expect(message).not.toContain("PRIVATE_DETAIL");
  });

  it.each(["SOMETHING_NEW", "ValueError", "", null, 7])("keeps %j generic", (code) => {
    const turn = failedTurn(code);
    expect(turn).toMatchObject({ status: "error", errorCode: "AGENT_ERROR" });
    expect(formatAgentChatErrorMessage("", turn.errorCode)).toBe(GENERIC);
  });
});
