import { describe, expect, it } from "vitest";

import {
  ALL_WELCOME_PROMPTS,
  starterPrompts,
  getPostSetupCuratedPrompts,
  getWelcomePrompts,
} from "@/lib/agent/agent-welcome-prompts";

describe("agent welcome prompts", () => {
  it("stays balanced on cold start and follows readable snapshots", () => {
    expect(starterPrompts(null)).toEqual(starterPrompts(null));
    expect(starterPrompts(null)).toHaveLength(4);
    const ready = starterPrompts({ statuses: { gmail: "connected", calendar: "connected" },
      readable: { gmail: true, calendar: true } });
    expect(ready).toEqual(["Which emails need a reply?", "What's on my calendar this week?",
      "Who has access to my information right now?", "Set a goal"]);
  });

  it("leads Set 0 with the four core first-run prompts", () => {
    expect(getWelcomePrompts(0)).toEqual([
      "Where can you help me?",
      "Connect my mail",
      "Set a goal",
      "Share my location with family",
    ]);

    expect(starterPrompts({ statuses: { gmail: "connected" }, readable: {} })).toEqual(starterPrompts(null));
  });

  it("never advertises an ungrounded capability or uses em/en dashes", () => {
    const text = ALL_WELCOME_PROMPTS.join("\n").toLowerCase();
    for (const unsupported of ["drive", "bank", "pchp", "puppy one"]) {
      expect(text).not.toContain(unsupported);
    }
    expect(ALL_WELCOME_PROMPTS.join("\n")).not.toMatch(/[—–]/);
  });

  it("does not suggest Connect my mail when Gmail is already connected", () => {
    const prompts = getPostSetupCuratedPrompts(["gmail"]);
    expect(prompts).toContain("Which emails need a reply?");
    expect(prompts).not.toContain("Connect my mail");
  });
});
