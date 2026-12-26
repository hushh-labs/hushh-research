import { readFileSync } from "node:fs";
import { join } from "node:path";

import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { CHAT_HELP_TOPICS, ChatHelpGuide } from "@/components/profile/chat-help-guide";
import { mailSections } from "@/lib/mail/mail-inbox-sections";

const words = CHAT_HELP_TOPICS.flatMap((topic) => [topic.title, ...topic.body]);

describe("Help: using chat and Mail", () => {
  it("opens one answer at a time from the keyboard or a tap", () => {
    render(<ChatHelpGuide />);
    const cards = screen.getByRole("button", { name: "Cards in chat" });
    const files = screen.getByRole("button", { name: "Saving a reply as a file" });

    fireEvent.click(cards);
    expect(cards).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText(/always wait for your tap/)).toBeVisible();

    fireEvent.click(files);
    expect(cards).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("Ask for a PDF or a spreadsheet when you want one.")).toBeVisible();
  });

  it("names every list in the Inbox", () => {
    for (const { label } of mailSections) expect(words.join(" ")).toContain(label);
  });

  it("uses plain words", () => {
    for (const line of words) {
      expect(line).not.toMatch(/[\u2013\u2014]/);
      expect(line).not.toMatch(
        /seamless|robust|comprehensive|leverage|\b(?:ADK|A2UI|OAuth|pod|vault|chip|tier|PCHP|Puppy)\b/i,
      );
      expect(line.split(/\s+/).length).toBeLessThanOrEqual(32);
    }
  });

  it("says the same on the native iPhone screen", () => {
    const scene = readFileSync(
      join(process.cwd(), "ios/App/App/Plugins/NativeProfileSupportScene.swift"),
      "utf8",
    );
    const block = scene.slice(scene.indexOf("enum NativeChatHelp"), scene.indexOf("struct NativeSupportContent"));
    const shown = [...block.matchAll(/"([^"]+)"/g)].map((match) => match[1]);

    expect(shown).toEqual(
      CHAT_HELP_TOPICS.flatMap((topic) => [topic.id, topic.title, ...topic.body]),
    );
    expect(scene).toContain("ForEach(NativeChatHelp.topics)");
  });
});
