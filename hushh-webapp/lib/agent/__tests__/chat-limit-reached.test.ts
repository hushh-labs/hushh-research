import { describe, expect, it } from "vitest";

import { consumeNativeAdkFrames, createNativeAdkTurnOutput } from "@/lib/a2ui/native-adk-visual-stream";
import { formatAgentChatErrorMessage } from "@/lib/services/agent-chat-client";

const LIMIT_FRAME = 'event: error\ndata: {"code":"CHAT_LIMIT_REACHED"}\n\n';

describe("Chat limit", () => {
  it("keeps the chat-limit code from the private agent's stream", () => {
    const { output } = consumeNativeAdkFrames(createNativeAdkTurnOutput(), LIMIT_FRAME);
    expect(output.status).toBe("error");
    expect(output.errorCode).toBe("CHAT_LIMIT_REACHED");
  });

  it("says what happened and how to go on", () => {
    const copy = formatAgentChatErrorMessage("", "CHAT_LIMIT_REACHED");
    expect(copy).toContain("1,000 chats");
    expect(copy).toContain("Open an older chat");
    expect(copy).toContain("delete one");
  });

  it("distinguishes a turn step limit from the number of saved chats", () => {
    const { output } = consumeNativeAdkFrames(
      createNativeAdkTurnOutput(),
      'event: error\ndata: {"code":"AGENT_RUNTIME_LLM_CALL_LIMIT"}\n\n',
    );
    expect(output.errorCode).toBe("AGENT_RUNTIME_LLM_CALL_LIMIT");
    expect(formatAgentChatErrorMessage("", output.errorCode)).toContain("Check completed steps");
  });

  it("an unknown code still reads as the generic failure", () => {
    const { output } = consumeNativeAdkFrames(
      createNativeAdkTurnOutput(),
      'event: error\ndata: {"code":"SOMETHING_INTERNAL"}\n\n',
    );
    expect(output.errorCode).toBe("AGENT_ERROR");
  });
});
