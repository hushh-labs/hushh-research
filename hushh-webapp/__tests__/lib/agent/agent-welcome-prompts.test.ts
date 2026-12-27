import { describe, expect, it } from "vitest";

import { ALL_WELCOME_PROMPTS, starterPrompts } from "@/lib/agent/agent-welcome-prompts";

describe("agent welcome prompts", () => {
  it("stays balanced on cold start and follows readable snapshots", () => {
    expect(starterPrompts(null)).toEqual(["Where can you help me?", "What do you remember about me?",
      "Who has access to my information right now?", "Set a goal"]);
    const ready = starterPrompts({ statuses: { gmail: "connected", calendar: "connected" },
      readable: { gmail: true, calendar: true } });
    expect(ready).toEqual(["Which emails need a reply?", "What's on my calendar this week?",
      "Who has access to my information right now?", "Set a goal"]);
    expect(starterPrompts({ statuses: { gmail: "connected" }, readable: {} })).toEqual(starterPrompts(null));
  });

  it("never advertises an ungrounded capability, a setup step, or uses em/en dashes", () => {
    const text = ALL_WELCOME_PROMPTS.join("\n").toLowerCase();
    for (const unsupported of ["drive", "bank", "pchp", "puppy one", "connect my mail", "share my location"]) {
      expect(text).not.toContain(unsupported);
    }
    expect(ALL_WELCOME_PROMPTS.join("\n")).not.toMatch(/[—–]/);
  });
});
