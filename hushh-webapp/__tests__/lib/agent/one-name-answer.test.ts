import { describe, expect, it } from "vitest";

import { parseOneNameAnswer, parseOneRenameRequest } from "@/lib/agent/one-name-preference";

describe("a name typed as the answer to the name question", () => {
  it("keeps the exact spelling and casing, including a space", () => {
    expect(parseOneNameAnswer("sharuk jr")).toBe("sharuk jr");
    expect(parseOneNameAnswer("  Jack  ")).toBe("Jack");
    expect(parseOneNameAnswer("Mary-Jane  O'Neil")).toBe("Mary-Jane O'Neil");
  });

  it("leaves an empty message, a question and a long request for One", () => {
    expect(parseOneNameAnswer("   ")).toBeNull();
    expect(parseOneNameAnswer("What can you do?")).toBeNull();
    expect(parseOneNameAnswer("Summarize my last five emails please")).toBeNull();
    expect(parseOneNameAnswer("a b c d e")).toBeNull();
  });
});

describe("an unambiguous request to rename the private agent", () => {
  it("accepts calling the agent a name and nothing about the person", () => {
    expect(parseOneRenameRequest("call yourself Max")).toBe("Max");
    expect(parseOneRenameRequest("Please call you sharuk jr.")).toBe("sharuk jr");
    expect(parseOneRenameRequest("change your name to Atlas")).toBe("Atlas");
    // "call me X" names the person and stays with the display-name tool.
    expect(parseOneRenameRequest("call me Max")).toBeNull();
    expect(parseOneRenameRequest("Call you at 5pm tomorrow?")).toBeNull();
  });
});
