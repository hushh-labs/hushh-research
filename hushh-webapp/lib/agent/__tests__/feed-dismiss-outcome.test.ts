import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { feedDismissOutcome } from "@/lib/agent/feed-dismiss-outcome";

describe("Feed dismissal from Chat", () => {
  it("offers Undo when this request hid the item", () => {
    expect(feedDismissOutcome({ token: "tok-7", itemIds: ["7"] })).toEqual({
      kind: "dismissed",
      summary: "Dismissed that Feed item.",
      undoToken: "tok-7",
    });
  });

  it("treats an item that was already dismissed as done, not as an error", () => {
    // FeedService.dismiss resolves null when the server accepted the request
    // but the row was already hidden, so no new Undo token exists.
    expect(feedDismissOutcome(null)).toEqual({
      kind: "already_dismissed",
      summary: "That Feed item was already dismissed.",
    });
  });

  it("the chat handler reports an already dismissed item as success", () => {
    const source = readFileSync(
      join(process.cwd(), "components/agent/agent-chat-workspace.tsx"),
      "utf8",
    );
    const start = source.indexOf('toolEvent.actionId === "feed.dismiss_item"');
    const handler = source.slice(start, source.indexOf('toolEvent.actionId === "tasks.remove"', start));
    expect(handler).toContain("feedDismissOutcome(await FeedService.dismiss(");
    expect(handler).not.toContain("if (!dismissal)");
  });
});
