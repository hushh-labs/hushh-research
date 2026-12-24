import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { sharedAccessStreamItem } from "@/lib/agent/one-stream-shared-access";
import type { FeedItem } from "@/lib/services/feed-service";

const HREF = "/one/consent?tab=active";

function feedRow(overrides: Partial<FeedItem>): FeedItem {
  return {
    id: "41",
    source_domain: "consent",
    event_type: "consent_granted",
    actor_label: null,
    metadata: {},
    read: false,
    created_at: "2026-12-17T10:00:00Z",
    ...overrides,
  } as FeedItem;
}

describe("Shared access card in One's chat", () => {
  it("shows nothing for a grant the owner made, whatever its description says", () => {
    // The hub's consent audit trigger writes owner-made grants (including the
    // standing read a new agent receives at setup) with no actor.
    for (const scope_description of [
      "Personal agent standing read (Nav-governed)",
      "Memory access for your agent",
      "Read your calendar",
    ]) {
      expect(
        sharedAccessStreamItem(
          feedRow({ metadata: { scope: "attr.memory.*", agent_id: "agent_one", scope_description } }),
          HREF,
        ),
      ).toBeNull();
    }
  });

  it("shows the card when a person shared with the owner", () => {
    const card = sharedAccessStreamItem(
      feedRow({ actor_label: "Alex", metadata: { scope_label: "Travel preferences" } }),
      HREF,
    );
    expect(card).toMatchObject({
      id: "feed:41",
      eventKind: "shared_access_unlocked",
      actorLabel: "Alex",
      headline: "Alex shared Travel preferences",
      href: HREF,
    });
  });

  it("ignores read rows and other event types", () => {
    expect(sharedAccessStreamItem(feedRow({ actor_label: "Alex", read: true }), HREF)).toBeNull();
    expect(
      sharedAccessStreamItem(feedRow({ actor_label: "Alex", event_type: "consent_revoked" }), HREF),
    ).toBeNull();
  });

  it("the chat holds Feed cards back while onboarding is still running", () => {
    const source = readFileSync(
      join(process.cwd(), "components/agent/agent-chat-workspace.tsx"),
      "utf8",
    );
    const feedRead = source.indexOf("const feed = await FeedService.list({");
    const guard = source.lastIndexOf("if (chatOnboardingPending) return;", feedRead);
    expect(guard).toBeGreaterThan(-1);
    expect(feedRead - guard).toBeLessThan(80);
    expect(source).toContain("const chatOnboardingPending = !chatOnboarding.resolved;");
    expect(source).toContain("sharedAccessStreamItem(");
    expect(source).not.toContain('headline: "Information shared with One"');
  });
});
