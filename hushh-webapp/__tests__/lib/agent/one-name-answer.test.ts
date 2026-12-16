import { describe, expect, it } from "vitest";

import {
  normalizeOneName,
  ONE_NAME_ANSWER_MAX_LENGTH,
  ONE_NAME_MAX_LENGTH,
  parseOneNameAnswer,
  parseOneRenameRequest,
} from "@/lib/agent/one-name-preference";

describe("responsive 16-character agent name cap", () => {
  it("caps saved and answered agent names at 16 characters so mobile header pills never truncate", () => {
    expect(ONE_NAME_MAX_LENGTH).toBe(16);
    expect(ONE_NAME_ANSWER_MAX_LENGTH).toBe(16);
    expect(normalizeOneName("CarbonX")).toBe("CarbonX");
    expect(normalizeOneName("Jarvis")).toBe("Jarvis");
    expect(normalizeOneName("Sharuk Jr")).toBe("Sharuk Jr");
    expect(normalizeOneName("A".repeat(16))).toBe("A".repeat(16));
    // Negative control: > 16 chars is rejected cleanly.
    expect(normalizeOneName("A".repeat(17))).toBeNull();
  });

  it("keeps exact spelling and casing up to 16 normalized characters", () => {
    expect(parseOneNameAnswer("sharuk jr")).toBe("sharuk jr");
    expect(parseOneNameAnswer("  Jack  ")).toBe("Jack");
    expect(parseOneNameAnswer("Mary-Jane  O'Neil")).toBe("Mary-Jane O'Neil");
  });

  it("leaves an empty message, a >16-char phrase, a question, and a long request for One", () => {
    expect(parseOneNameAnswer("   ")).toBeNull();
    expect(parseOneNameAnswer("What can you do?")).toBeNull();
    expect(parseOneNameAnswer("Summarize my last five emails please")).toBeNull();
    expect(parseOneNameAnswer("Captain VeryLongName")).toBeNull();
    expect(parseOneNameAnswer("a b c d e")).toBeNull();
  });
});

describe("an unambiguous request to rename the private agent", () => {
  it("accepts calling the agent a name <= 16 chars and nothing about the person", () => {
    expect(parseOneRenameRequest("call yourself Max")).toBe("Max");
    expect(parseOneRenameRequest("Please call you sharuk jr.")).toBe("sharuk jr");
    expect(parseOneRenameRequest("change your name to Jarvis")).toBe("Jarvis");
    expect(parseOneRenameRequest("change your name to SuperLongAgentIdentifier")).toBeNull();
    // "call me X" names the person and stays with the display-name tool.
    expect(parseOneRenameRequest("call me Max")).toBeNull();
    expect(parseOneRenameRequest("Call you at 5pm tomorrow?")).toBeNull();
  });
});
