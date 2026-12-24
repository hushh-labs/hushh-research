import { describe, expect, it } from "vitest";

import { formatAgentChatErrorMessage } from "@/lib/services/agent-chat-client";

describe("An empty model reply", () => {
  it("says plainly that the reply did not finish", () => {
    expect(formatAgentChatErrorMessage("", "AGENT_RUNTIME_EMPTY_RESPONSE")).toBe(
      "The reply did not finish. Try again.",
    );
  });
});
