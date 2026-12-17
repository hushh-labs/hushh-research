import { describe, expect, it } from "vitest";

import {
  ALL_WELCOME_PROMPTS,
  getWelcomePromptSetIndex,
  getWelcomePrompts,
} from "@/lib/agent/agent-welcome-prompts";

describe("agent welcome prompts", () => {
  it("leads Set 0 with the first-run curiosity + everyday mix and rotates without immediate repeats", () => {
    expect(getWelcomePrompts(0)).toEqual([
      "How does the world subscribe to me with PCHP?",
      "What can Puppy One run locally on my own device?",
      "Who has access to my information right now?",
    ]);

    const first = getWelcomePromptSetIndex(null, 0.5);
    const next = getWelcomePromptSetIndex(first, 0.5);

    expect(getWelcomePrompts(first)).toHaveLength(3);
    expect(next).not.toBe(first);
  });

  it("offers grounded curiosity and everyday prompts across the deck", () => {
    expect(ALL_WELCOME_PROMPTS).toEqual([
      "How does the world subscribe to me with PCHP?",
      "What can Puppy One run locally on my own device?",
      "Who has access to my information right now?",
      "What's on my calendar this week?",
      "Which emails need a reply?",
      "Find 30 free minutes tomorrow afternoon",
      "What do you remember about me?",
      "Draft a thank-you email",
      "Brief me on my mail",
      "How are US markets moving today?",
      "Check live quotes for AAPL, MSFT, and NVDA",
      "What's the latest news moving NVDA?",
      "Show my portfolio holdings and health score",
      "Import my brokerage portfolio or link Plaid",
      "Find and recommend a verified financial advisor",
    ]);
  });

  it("never advertises an ungrounded capability or uses em/en dashes", () => {
    const text = ALL_WELCOME_PROMPTS.join("\n").toLowerCase();
    for (const unsupported of ["drive", "bank", "share my"]) {
      expect(text).not.toContain(unsupported);
    }
    expect(ALL_WELCOME_PROMPTS.join("\n")).not.toMatch(/[—–]/);
  });
});
